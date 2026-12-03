/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { directoryCommand, getDirPathCompletions } from './directoryCommand.js';
import {
  expandHomeDir,
  loadServerHierarchicalMemory,
  type Config,
  type WorkspaceContext,
} from '@qwen-code/qwen-code-core';
import type { CommandContext, SlashCommandActionReturn } from './types.js';
import { SettingScope } from '../../config/settings.js';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';

// 【補足】このファイルの役割: スラッシュコマンド `/directory`（directoryCommand.ts）と、そのパス補完関数
// getDirPathCompletions() の単体テスト。`/directory add <path>[,<path>...]` はワークスペースにディレクトリを追加し、
// `/directory show` は現在のワークスペースディレクトリ一覧を表示する。
// add の主な処理（テストで検証する内容）:
// 1. WorkspaceContext.addDirectory() でディレクトリを追加（存在しない等は例外 or スキップ）。
// 2. 実際に追加されたパスだけをワークスペース設定 context.includeDirectories に永続化。
// 3. LLM クライアントの addDirectoryContext() でモデルに新ディレクトリを通知。
// 4. 設定次第で、追加ディレクトリも含めて QWEN.md などのメモリー（コンテキストファイル）を再読み込み。
// loadServerHierarchicalMemory（メモリーファイルを階層的に読み込むコア関数）は実ファイル読み込みを避けるためモック化している。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    loadServerHierarchicalMemory: vi.fn(),
  };
});

describe('directoryCommand', () => {
  let mockContext: CommandContext;
  let mockConfig: Config;
  let mockWorkspaceContext: WorkspaceContext;
  let mockWorkspaceDirectories: string[];
  // 【補足】親コマンドの subCommands 配列から add / show サブコマンドを取り出しておく。
  const addCommand = directoryCommand.subCommands?.find(
    (c) => c.name === 'add',
  );
  const showCommand = directoryCommand.subCommands?.find(
    (c) => c.name === 'show',
  );

  // 【補足】ACP モードでも使えるよう、親・サブコマンドすべての supportedModes に 'acp' があることを確認する。
  it('declares acp in supportedModes for parent and subcommands', () => {
    expect(directoryCommand.supportedModes).toEqual(['interactive', 'acp']);
    expect(addCommand!.supportedModes).toEqual(['interactive', 'acp']);
    expect(showCommand!.supportedModes).toEqual(['interactive', 'acp']);
  });

  // 【補足】入力補助として表示される引数ヒント（カンマ区切りで複数パス可）を確認する。
  it('add subcommand has argumentHint', () => {
    expect(addCommand!.argumentHint).toBe('<path>[,<path>,...]');
  });

  // 【補足】サブコマンドなしの `/directory` は使い方（/directory add ...）を案内することを確認する。
  it('returns usage hint when invoked without a subcommand', async () => {
    const result = await directoryCommand.action?.({} as CommandContext, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('/directory add'),
    });
  });

  // 【補足】各テスト共通のモック:
  // - mockWorkspaceDirectories: ワークスペースのディレクトリ一覧（状態）。addDirectory モックは正規化したパスを重複なく追加する。
  // - mockConfig: add の処理が参照する Config メソッドだけを最小限に用意（サンドボックス判定・LLM クライアント・メモリー関連など）。
  // - mockContext.services.settings: setValue で設定の永続化を記録する。workspace.settings は解決済みの値、
  //   originalSettings はファイルに書かれた元の値（環境変数表記などを含む）。
  // path.normalize は Windows でも同じテストが通るようにパス区切りを OS に合わせるため。
  beforeEach(() => {
    mockWorkspaceDirectories = [
      path.normalize('/home/user/project1'),
      path.normalize('/home/user/project2'),
    ];
    mockWorkspaceContext = {
      addDirectory: vi.fn((directory: string) => {
        const normalizedDirectory = path.normalize(directory);
        if (!mockWorkspaceDirectories.includes(normalizedDirectory)) {
          mockWorkspaceDirectories.push(normalizedDirectory);
        }
      }),
      getDirectories: vi.fn(() => [...mockWorkspaceDirectories]),
    } as unknown as WorkspaceContext;

    mockConfig = {
      getWorkspaceContext: () => mockWorkspaceContext,
      isRestrictiveSandbox: vi.fn().mockReturnValue(false),
      getLlmClient: vi.fn().mockReturnValue({
        addDirectoryContext: vi.fn(),
      }),
      getWorkingDir: () => '/test/dir',
      shouldLoadMemoryFromIncludeDirectories: () => false,
      isSafeMode: () => false,
      getDebugMode: () => false,
      getFileService: () => ({}),
      getExtensionContextFilePaths: () => [],
      getFileFilteringOptions: () => ({ ignore: [], include: [] }),
      setUserMemory: vi.fn(),
      setMemoryFileCount: vi.fn(),
    } as unknown as Config;

    mockContext = {
      services: {
        config: mockConfig,
        settings: {
          merged: {},
          workspace: {
            settings: {},
            originalSettings: {},
          },
          setValue: vi.fn(),
        },
      },
      ui: {
        addItem: vi.fn(),
      },
    } as unknown as CommandContext;
  });

  // 【補足】show サブコマンドのテスト群。
  describe('show', () => {
    // 【補足】Config が無い場合はエラーを返すことを確認する。
    it('should return error when config is null', async () => {
      if (!showCommand?.action) throw new Error('No action');
      const nullConfigContext = {
        services: { config: null },
      } as unknown as CommandContext;
      const result = await showCommand.action(nullConfigContext, '');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Configuration'),
      });
    });

    // 【補足】ワークスペースのディレクトリ一覧を箇条書きで返すことを確認する。
    it('should return the list of directories', async () => {
      if (!showCommand?.action) throw new Error('No action');
      const result = await showCommand.action(mockContext, '');
      expect(mockWorkspaceContext.getDirectories).toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: `Current workspace directories:\n- ${path.normalize(
          '/home/user/project1',
        )}\n- ${path.normalize('/home/user/project2')}`,
      });
    });
  });

  // 【補足】add サブコマンドのテスト群。
  describe('add', () => {
    // 【補足】Config が無い場合はエラーを返すことを確認する。
    it('should return error when config is null', async () => {
      if (!addCommand?.action) throw new Error('No action');
      const nullConfigContext = {
        services: { config: null },
      } as unknown as CommandContext;
      const result = await addCommand.action(nullConfigContext, '/some/path');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Configuration'),
      });
    });

    // 【補足】パス未指定ならエラーを返すことを確認する。
    it('should return an error if no path is provided', async () => {
      if (!addCommand?.action) throw new Error('No action');
      const result = await addCommand.action(mockContext, '');
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Please provide at least one path to add.',
      });
    });

    // 【補足】制限の厳しいサンドボックス（isRestrictiveSandbox）ではディレクトリ追加を拒否することを確認する
    // （サンドボックスにマウントされていない場所をモデルに触らせないため）。
    it('should return an error on restrictive sandbox', async () => {
      vi.mocked(mockConfig.isRestrictiveSandbox).mockReturnValue(true);
      if (!addCommand?.action) throw new Error('No action');
      const result = await addCommand.action(mockContext, '/some/path');
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('restrictive sandbox'),
      });
    });

    // 【補足】区切りはカンマだけで、空白を含むパスを分割しないことを確認する。
    it('should handle paths with spaces without splitting on space', async () => {
      const spacePath = path.normalize('/home/user/My Project');
      if (!addCommand?.action) throw new Error('No action');
      const result = await addCommand.action(mockContext, spacePath);
      expect(mockWorkspaceContext.addDirectory).toHaveBeenCalledWith(spacePath);
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          `Successfully added directories:\n- ${spacePath}`,
        ),
      });
    });

    // 【補足】単一パスの正常系: addDirectory が呼ばれ、成功メッセージが返る。
    it('should call addDirectory and return a success message for a single path', async () => {
      const newPath = path.normalize('/home/user/new-project');
      if (!addCommand?.action) throw new Error('No action');
      const result = await addCommand.action(mockContext, newPath);
      expect(mockWorkspaceContext.addDirectory).toHaveBeenCalledWith(newPath);
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          `Successfully added directories:\n- ${newPath}`,
        ),
      });
    });

    // 【補足】`~\new-project` のような Windows 形式のホーム相対パスもホームディレクトリに展開してから追加することを確認する。
    it('should expand Windows-style home-relative paths before adding directories', async () => {
      const homeProject = path.join(os.homedir(), 'new-project');

      if (!addCommand?.action) throw new Error('No action');
      await addCommand.action(mockContext, '~\\new-project');

      expect(mockWorkspaceContext.addDirectory).toHaveBeenCalledWith(
        homeProject,
      );
    });

    // 【補足】追加したディレクトリが既存の値を残したままワークスペース設定 context.includeDirectories に保存されることを確認する
    // （次回起動時にも同じディレクトリが含まれるようにするため）。
    it('should persist added directories to workspace settings', async () => {
      const existingPath = path.normalize('/home/user/existing-project');
      const newPath = path.normalize('/home/user/new-project');
      mockContext.services.settings.workspace.settings = {
        context: { includeDirectories: [existingPath] },
      };
      mockContext.services.settings.workspace.originalSettings = {
        context: { includeDirectories: [existingPath] },
      };

      if (!addCommand?.action) throw new Error('No action');
      await addCommand.action(mockContext, newPath);

      expect(mockContext.services.settings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'context.includeDirectories',
        [existingPath, newPath],
      );
    });

    // 【補足】既に設定にあるディレクトリを再度追加しても、設定値が重複しないことを確認する。
    it('should not duplicate existing workspace settings when persisting', async () => {
      const existingPath = path.normalize('/home/user/existing-project');
      mockContext.services.settings.workspace.settings = {
        context: { includeDirectories: [existingPath] },
      };
      mockContext.services.settings.workspace.originalSettings = {
        context: { includeDirectories: [existingPath] },
      };

      if (!addCommand?.action) throw new Error('No action');
      await addCommand.action(mockContext, existingPath);

      expect(mockContext.services.settings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'context.includeDirectories',
        [existingPath],
      );
    });

    // 【補足】「include ディレクトリからもメモリーを読む」設定が有効なとき、追加後にメモリーを再読み込みし、
    // その結果（メモリー本文・コンテキストファイルのパス一覧）が Config に反映されることを確認する。
    // 拡張機能のルール定義元（extensionRuleSources）も読み込み処理へ渡されることを確認している。
    it('refreshes context file paths when reloading memory from include directories', async () => {
      vi.mocked(loadServerHierarchicalMemory).mockResolvedValue({
        memoryContent: 'reloaded memory',
        fileCount: 2,
        contextFilePaths: ['a/QWEN.md', '~/.qwen/QWEN.md'],
        ruleCount: 0,
        conditionalRules: [],
        projectRoot: '/test/dir',
      });
      mockConfig.shouldLoadMemoryFromIncludeDirectories = () => true;
      const extensionRuleSources = [
        { name: 'charts', dir: '/ext/charts/rules' },
      ];
      mockConfig.getExtensionRuleSources = () => extensionRuleSources;
      mockConfig.getFolderTrust = vi.fn().mockReturnValue(true);
      mockConfig.getContextRuleExcludes = vi.fn().mockReturnValue([]);
      mockConfig.setContextFilePaths = vi.fn();
      mockConfig.setConditionalRulesRegistry = vi.fn();
      mockContext.ui.setMemoryFileCount = vi.fn();

      if (!addCommand?.action) throw new Error('No action');
      await addCommand.action(
        mockContext,
        path.normalize('/home/user/new-project'),
      );

      // Pin the CWD anchor (getWorkingDir, not process.cwd) and the new
      // directory so an anchor regression can't slip through green.
      // 日本語
      // 基準となる CWD（process.cwd ではなく getWorkingDir）と新ディレクトリを固定して検証する。
      // 基準ディレクトリの取り違え（リグレッション）があってもテストが通ってしまう、ということを防ぐため。
      expect(loadServerHierarchicalMemory).toHaveBeenCalledWith(
        '/test/dir',
        expect.arrayContaining([path.normalize('/home/user/new-project')]),
        expect.anything(),
        expect.anything(),
        true,
        'tree',
        expect.anything(),
        expect.objectContaining({ extensionRuleSources }),
      );
      expect(mockConfig.setUserMemory).toHaveBeenCalledWith('reloaded memory');
      expect(mockConfig.setContextFilePaths).toHaveBeenCalledWith([
        'a/QWEN.md',
        '~/.qwen/QWEN.md',
      ]);
    });

    // 【補足】WorkspaceContext が追加をスキップした（存在しない等で一覧が変化しない）ディレクトリは、
    // 設定に保存せず、成功メッセージも出さないことを確認する。mockImplementation(() => undefined) で「何もしない」addDirectory にしている。
    it('should not persist directories skipped by the workspace context', async () => {
      const skippedPath = path.normalize('/home/user/missing-project');
      vi.mocked(mockWorkspaceContext.addDirectory).mockImplementation(
        () => undefined,
      );

      if (!addCommand?.action) throw new Error('No action');
      const result = (await addCommand.action(
        mockContext,
        skippedPath,
      )) as SlashCommandActionReturn;

      expect(mockContext.services.settings.setValue).not.toHaveBeenCalled();
      expect(result).toMatchObject({ type: 'message', messageType: 'info' });
      expect((result as { content: string }).content).not.toContain(
        'Successfully added directories',
      );
    });

    // 【補足】既にワークスペースにあるディレクトリは「already in workspace」と表示し、設定の書き込みも成功メッセージも出さない。
    it('should return already-added directories without a success message', async () => {
      const existingPath = path.normalize('/home/user/project1');

      if (!addCommand?.action) throw new Error('No action');
      const result = await addCommand.action(mockContext, existingPath);

      expect(mockContext.services.settings.setValue).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('already in workspace'),
      });
      expect((result as { content: string }).content).toContain(existingPath);
      expect((result as { content: string }).content).not.toContain(
        'Successfully added',
      );
    });

    // 【補足】設定ファイル上で `$HOME/...` のような環境変数表記で書かれた既存エントリは、解決後の値ではなく
    // 元の表記（originalSettings の値）のまま保存し直すことを確認する（ユーザーの書いた設定を勝手に書き換えないため）。
    it('should preserve env-var-form include directories when persisting', async () => {
      const originalExistingPath = '$HOME/existing-project';
      const resolvedExistingPath = path.normalize(
        '/home/user/existing-project',
      );
      const newPath = path.normalize('/home/user/new-project');
      mockContext.services.settings.workspace.settings = {
        context: { includeDirectories: [resolvedExistingPath] },
      };
      mockContext.services.settings.workspace.originalSettings = {
        context: { includeDirectories: [originalExistingPath] },
      };

      if (!addCommand?.action) throw new Error('No action');
      await addCommand.action(mockContext, newPath);

      expect(mockContext.services.settings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'context.includeDirectories',
        [originalExistingPath, newPath],
      );
    });

    // 【補足】シンボリックリンク等で、入力パスと WorkspaceContext が実際に受け入れたパスが異なる場合、
    // 受け入れられた側（実パス）を保存・表示することを確認する。
    it('should persist the directory path accepted by the workspace context', async () => {
      const inputPath = 'linked-project';
      const acceptedPath = path.normalize('/home/user/real-project');
      vi.mocked(mockWorkspaceContext.addDirectory).mockImplementation(() => {
        mockWorkspaceDirectories.push(acceptedPath);
      });

      if (!addCommand?.action) throw new Error('No action');
      const result = await addCommand.action(mockContext, inputPath);

      expect(mockContext.services.settings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'context.includeDirectories',
        [acceptedPath],
      );
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          `Successfully added directories:\n- ${acceptedPath}`,
        ),
      });
    });

    // 【補足】カンマ区切りの複数パスそれぞれに addDirectory が呼ばれ、まとめて成功メッセージに並ぶことを確認する。
    it('should call addDirectory for each path and return a success message for multiple paths', async () => {
      const newPath1 = path.normalize('/home/user/new-project1');
      const newPath2 = path.normalize('/home/user/new-project2');
      if (!addCommand?.action) throw new Error('No action');
      const result = await addCommand.action(
        mockContext,
        `${newPath1},${newPath2}`,
      );
      expect(mockWorkspaceContext.addDirectory).toHaveBeenCalledWith(newPath1);
      expect(mockWorkspaceContext.addDirectory).toHaveBeenCalledWith(newPath2);
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          `Successfully added directories:\n- ${newPath1}\n- ${newPath2}`,
        ),
      });
    });

    // 【補足】addDirectory が例外を投げたら、どのパスで何が起きたかを含むエラーを返すことを確認する。
    it('should return an error if addDirectory throws an exception', async () => {
      const error = new Error('Directory does not exist');
      vi.mocked(mockWorkspaceContext.addDirectory).mockImplementation(() => {
        throw error;
      });
      const newPath = path.normalize('/home/user/invalid-project');
      if (!addCommand?.action) throw new Error('No action');
      const result = await addCommand.action(mockContext, newPath);
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining(
          `Error adding '${newPath}': ${error.message}`,
        ),
      });
    });

    // 【補足】一部成功・一部失敗の場合: 成功分と失敗分の両方を表示し、成功分だけを設定に保存することを確認する。
    it('should handle a mix of successful and failed additions', async () => {
      const validPath = path.normalize('/home/user/valid-project');
      const invalidPath = path.normalize('/home/user/invalid-project');
      const error = new Error('Directory does not exist');
      vi.mocked(mockWorkspaceContext.addDirectory).mockImplementation(
        (p: string) => {
          if (p === invalidPath) {
            throw error;
          }
          if (!mockWorkspaceDirectories.includes(p)) {
            mockWorkspaceDirectories.push(p);
          }
        },
      );

      if (!addCommand?.action) throw new Error('No action');
      const result = await addCommand.action(
        mockContext,
        `${validPath},${invalidPath}`,
      );

      // Mixed result should be warning type since some paths succeeded
      // 日本語: 一部のパスは成功しているので、混在した結果は warning 種別になるはず
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'warning',
      });
      const content = (result as { content: string }).content;
      expect(content).toContain(
        `Successfully added directories:\n- ${validPath}`,
      );
      expect(content).toContain(
        `Error adding '${invalidPath}': ${error.message}`,
      );
      expect(mockContext.services.settings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'context.includeDirectories',
        [validPath],
      );
    });

    // 【補足】ディレクトリ追加自体は成功したが、モデルへの通知（addDirectoryContext）が失敗した場合、
    // 成功メッセージに加えて通知失敗を warning として伝えることを確認する（名前の gemini は上流 Gemini CLI 由来）。
    it('should warn when gemini.addDirectoryContext throws', async () => {
      vi.mocked(mockConfig.getLlmClient).mockReturnValue({
        addDirectoryContext: vi
          .fn()
          .mockRejectedValue(new Error('gemini unavailable')),
      } as unknown as ReturnType<typeof mockConfig.getLlmClient>);
      const newPath = path.normalize('/home/user/new-project');
      if (!addCommand?.action) throw new Error('No action');
      const result = await addCommand.action(mockContext, newPath);
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'warning',
      });
      const content = (result as { content: string }).content;
      expect(content).toContain(
        'Error notifying model of new directories: gemini unavailable',
      );
      expect(content).toContain('Successfully added directories');
    });
  });
  // 【補足】コアの expandHomeDir() が `%userprofile%\Documents` のような Windows 形式をホームディレクトリに展開することを確認する。
  // path.win32 を使い、実行 OS に関係なく Windows のパス規則で比較している。
  it('should correctly expand a Windows-style home directory path', () => {
    const windowsPath = '%userprofile%\\Documents';
    const expectedPath = path.win32.join(os.homedir(), 'Documents');
    const result = expandHomeDir(windowsPath);
    expect(path.win32.normalize(result)).toBe(
      path.win32.normalize(expectedPath),
    );
  });
});

// 【補足】ディレクトリパスの補完候補を返す getDirPathCompletions() のテスト。
// 実際の一時ディレクトリ（os.tmpdir() 配下）にファイルツリーを作って検証する（モックではなく本物のファイルシステム）。
describe('getDirPathCompletions', () => {
  let tempTestDir = '';

  beforeEach(() => {
    // Clean up any previous test runs
    // 日本語: 前回のテスト実行で作ったものがあれば片付ける
    if (tempTestDir) {
      try {
        fs.rmSync(tempTestDir, { recursive: true, force: true });
      } catch (err) {
        // ignore cleanup errors
        // 日本語: 後片付けのエラーは無視する（`void err` は未使用変数の lint エラーを避けるための書き方）
        void err;
      }
    }

    tempTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-dir-test-'));
    // Create a nested directory structure: root/sub1, root/sub2, root/sub1/deep
    // 日本語: 入れ子のディレクトリ構造を作る: root/sub1, root/sub2, root/sub1/deep
    fs.mkdirSync(tempTestDir, { recursive: true });
    fs.mkdirSync(path.join(tempTestDir, 'sub1'), { recursive: true });
    fs.mkdirSync(path.join(tempTestDir, 'sub2'), { recursive: true });
    fs.mkdirSync(path.join(tempTestDir, 'sub1', 'deep'), { recursive: true });
    // Add some non-directory files (should be filtered out)
    // 日本語: ディレクトリでないファイルも置く（補完候補からは除外されるべき）
    fs.writeFileSync(path.join(tempTestDir, 'file.txt'), '');
    fs.writeFileSync(path.join(tempTestDir, 'sub1', 'nested.txt'), '');
  });

  // 【補足】afterAll はこのファイルで import されていないが、packages/cli/vitest.config.ts の `globals: true` 設定によりグローバルに利用できる。
  afterAll(() => {
    // Cleanup after all tests
    // 日本語: すべてのテストの後に片付ける
    if (tempTestDir) {
      try {
        fs.rmSync(tempTestDir, { recursive: true, force: true });
      } catch (err) {
        // ignore cleanup errors
        // 日本語: 後片付けのエラーは無視する
        void err;
      }
    }
  });

  describe('directory completions should include isDirectory flag', () => {
    // 【補足】末尾に `/` を付けると、そのディレクトリの「中」を候補として返す。各候補は isDirectory: true で、
    // さらに下へ辿れるよう末尾にパス区切りが付く。先頭の候補は入力したディレクトリ自身（#7318 の対応）。
    it('should return suggestions with isDirectory: true and trailing /', () => {
      // Use "/" suffix so getDirPathCompletions searches INSIDE the directory
      // 日本語: 末尾に "/" を付け、getDirPathCompletions がディレクトリの「中」を探すようにする
      const results = getDirPathCompletions(`${tempTestDir}/`);

      expect(results.length).toBeGreaterThan(0);

      // Each suggestion should be a CommandCompletionItem with isDirectory: true
      // 日本語: 各候補は isDirectory: true を持つ CommandCompletionItem であるべき
      results.forEach((suggestion) => {
        expect(suggestion.value).toBeDefined();
        expect(suggestion.isDirectory).toBe(true);

        // Directory values should end with path separator for continued navigation
        // 日本語: 続けて下の階層へ辿れるよう、ディレクトリの値はパス区切りで終わるべき
        expect(suggestion.value.endsWith(path.sep)).toBe(true);
      });

      // The first result should be the typed directory itself (#7318)
      // 日本語: 最初の結果は入力したディレクトリ自身であるべき（#7318）
      const normalizedTempDir = tempTestDir.endsWith(path.sep)
        ? tempTestDir
        : tempTestDir + path.sep;
      expect(results[0].value).toBe(normalizedTempDir);

      // Remaining results should be child directories
      // 日本語: 残りの結果は子ディレクトリであるべき
      const childBasenames = results
        .slice(1)
        .map((s) => path.basename(s.value.slice(0, -1)));
      expect(childBasenames).toEqual(expect.arrayContaining(['sub1', 'sub2']));
    });

    // 【補足】途中まで入力した名前（su）で前方一致の絞り込みをし、ファイル（file.txt）や孫ディレクトリは含めないことを確認する。
    it('should filter by prefix while preserving isDirectory flag', () => {
      const results = getDirPathCompletions(`${tempTestDir}/su`);

      expect(results.length).toBeGreaterThan(0);

      // Only directories starting with "su" should be returned
      // 日本語: "su" で始まるディレクトリだけが返るべき
      results.forEach((suggestion) => {
        expect(suggestion.isDirectory).toBe(true);
        const sepRe = path.sep === '\\' ? '\\\\' : path.sep;
        expect(suggestion.value).toMatch(new RegExp(`${sepRe}su.+$`));
        // Only top-level directories matching the prefix are returned
        // 日本語: 前方一致した最上位（直下）のディレクトリだけが返る
        const basename = path.basename(suggestion.value.slice(0, -1));
        expect(basename).toMatch(/^su/);
        const dirname = path.dirname(suggestion.value);
        expect(dirname).toContain(tempTestDir);
      });
    });

    // 【補足】`~\名前の一部` のような Windows 形式のホーム相対パスでも補完できることを確認する。
    // 実際のホームディレクトリに一時ディレクトリを作るため、finally で必ず削除する。
    it('should complete Windows-style home-relative paths', () => {
      const homeSubdir = fs.mkdtempSync(
        path.join(os.homedir(), `qwen-dir-complete-${process.pid}-`),
      );
      const partialName = path.basename(homeSubdir).slice(0, -2);

      try {
        const results = getDirPathCompletions(`~\\${partialName}`);

        expect(results.length).toBeGreaterThan(0);
        expect(
          results.some(
            (suggestion) => suggestion.value === homeSubdir + path.sep,
          ),
        ).toBe(true);
        results.forEach((suggestion) => {
          expect(suggestion.isDirectory).toBe(true);
          expect(path.basename(suggestion.value.slice(0, -1))).toContain(
            partialName,
          );
          expect(suggestion.value.endsWith(path.sep)).toBe(true);
        });
      } finally {
        fs.rmSync(homeSubdir, { recursive: true, force: true });
      }
    });

    // 【補足】カンマ区切りの複数パス入力では、最後の要素だけを補完対象にすることを確認する。
    it('should support comma-separated paths with isDirectory flag on last segment', () => {
      const multiPath = `${tempTestDir}, ${tempTestDir}/`;
      const results = getDirPathCompletions(multiPath);

      expect(results.length).toBeGreaterThan(0);

      // Results should start with the prefix from first part
      // 日本語: 結果は最初の要素のプレフィックスで始まるべき
      results.forEach((suggestion) => {
        expect(suggestion.isDirectory).toBe(true);
        expect(suggestion.value.startsWith(`${tempTestDir}`)).toBe(true);
        expect(suggestion.value.endsWith(path.sep)).toBe(true);
      });
    });

    // 【補足】深い階層（sub1/）でも、自身 + 直下のディレクトリ（deep）が候補になることを確認する。
    it('should handle deeply nested directories with isDirectory flag', () => {
      // Navigate into sub1
      // 日本語: sub1 の中へ移動する
      const deepResults = getDirPathCompletions(`${tempTestDir}/sub1/`);

      expect(deepResults.length).toBeGreaterThan(0);

      // First result should be the typed directory itself (#7318)
      // 日本語: 最初の結果は入力したディレクトリ自身であるべき（#7318）
      const sub1Path = path.join(tempTestDir, 'sub1') + path.sep;
      expect(deepResults[0].value).toBe(sub1Path);

      // Remaining results should be directories inside sub1
      // 日本語: 残りの結果は sub1 の中のディレクトリであるべき
      deepResults.slice(1).forEach((suggestion) => {
        expect(suggestion.isDirectory).toBe(true);
        expect(suggestion.value).toContain('sub1');
        expect(suggestion.value.endsWith(path.sep)).toBe(true);
        const basename = path.basename(suggestion.value.slice(0, -1));
        expect(basename).toBe('deep');
      });
    });
  });
});
