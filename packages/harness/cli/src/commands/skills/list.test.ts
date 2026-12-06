/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/skills/list.ts の handleList() / createListCommand()
// （`qwen skills list`）を検証するユニットテスト。
// handleList は設定を解決 → loadCliConfig() で CLI 用 Config を作って初期化 → SkillManager から
// 発見済みスキルを取得 → 有効/無効・組み込み（built-in）の印を付けて stdout に一覧表示する。
// 設定サービスと loadCliConfig をモックし、Config 生成時の引数と表示内容を検証する。
// 【補足】mockResolve は設定サービスの resolve()（解決済み設定を返す）のモック。
// vi.mock ファクトリーから参照するため vi.hoisted で作っている。
const mockResolve = vi.hoisted(() => vi.fn());
vi.mock('../../config/createCliSettingsService.js', () => ({
  createCliSettingsService: vi.fn(() => ({ resolve: mockResolve })),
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
import { type Config, type PluginManagerFactory } from '@qwen-code/core';
import { handleList, createListCommand } from './list.js';
import type { LoadedSettings } from '../../config/settings.js';
import { loadCliConfig } from '../../config/config.js';
import chalk from 'chalk';

// 【補足】core は本物を使い、デバッグロガーだけを test-utils/mockDebugLogger.ts の補助関数で差し替える。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const { mockCoreDebugLogger } = await import(
    '../../test-utils/mockDebugLogger.js'
  );
  return mockCoreDebugLogger(
    await importOriginal<typeof import('@qwen-code/core')>(),
    {
      stripAnsi: false,
    },
  );
});

// 【補足】settings.js と config.js は自動モック（全エクスポートが空のモック関数になる）。
// loadCliConfig の戻り値は各テストで mockResolvedValue により指定する。
vi.mock('../../config/settings.js');
vi.mock('../../config/config.js');
vi.mock('../../utils/exitCli.js', () => ({
  exitCli: vi.fn(),
}));

describe('skills list command', () => {
  const mockLoadSettings = mockResolve;
  const mockLoadCliConfig = vi.mocked(loadCliConfig);
  let stdoutWriteSpy: MockInstance<typeof process.stdout.write>;

  // 【補足】解決済み設定は空の merged を返し、stdout をスパイで捕捉する。
  // mockLoadSettings は名前こそ loadSettings だが、実体は設定サービスの resolve() のモック。
  beforeEach(async () => {
    vi.clearAllMocks();
    mockLoadSettings.mockReturnValue({
      merged: {},
    } as unknown as LoadedSettings);
    stdoutWriteSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('handleList', () => {
    // 【補足】製品側から渡されたプラグインマネージャー生成関数（PluginManagerFactory）が、
    // loadCliConfig の第 4 引数（オプション）にそのまま渡ること。プラグイン提供のスキルも
    // 発見対象にするために必要な配線。
    it('passes a product plugin factory to discovery configuration', async () => {
      const pluginManagerFactory = vi.fn<PluginManagerFactory>();
      mockLoadCliConfig.mockResolvedValue({
        initialize: vi.fn().mockResolvedValue(undefined),
        getSkillManager: () => ({ getAllSkills: () => [] }),
      } as unknown as Config);

      await handleList({}, pluginManagerFactory);

      expect(mockLoadCliConfig.mock.calls[0]?.[3]).toEqual({
        cwd: process.cwd(),
        pluginManagerFactory,
      });
    });

    // 【補足】loadCliConfig が (解決済み設定, セッション ID 'skills-list-session', CLI 引数, { cwd }) で
    // 呼ばれ、第 1 引数が resolve() の戻り値そのもの（同一オブジェクト）であることを toBe で確認する。
    // スキルが 0 件なら「No skills discovered.」と表示する。
    it('should log a message if no skills are discovered', async () => {
      const mockConfig = {
        initialize: vi.fn().mockResolvedValue(undefined),
        getSkillManager: vi.fn().mockReturnValue({
          getAllSkills: vi.fn().mockReturnValue([]),
        }),
      };
      mockLoadCliConfig.mockResolvedValue(mockConfig as unknown as Config);

      await handleList({});
      const loadedSettings = mockLoadSettings.mock.results[0]?.value;

      expect(mockLoadCliConfig).toHaveBeenCalledWith(
        loadedSettings,
        'skills-list-session',
        expect.anything(),
        { cwd: process.cwd() },
      );
      expect(mockLoadCliConfig.mock.calls[0]?.[0]).toBe(loadedSettings);

      expect(stdoutWriteSpy).toHaveBeenCalledWith('No skills discovered.\n');
    });

    // 【補足】見出しと各スキル名、有効は緑の [Enabled]、無効は赤の [Disabled] が表示されること。
    // chalk（端末の色付け）の出力文字列を期待値にも使い、色付きのまま比較している。
    it('should list all discovered skills', async () => {
      const skills = [
        {
          name: 'skill1',
          description: 'desc1',
          disabled: false,
          location: '/path/to/skill1',
        },
        {
          name: 'skill2',
          description: 'desc2',
          disabled: true,
          location: '/path/to/skill2',
        },
      ];
      const mockConfig = {
        initialize: vi.fn().mockResolvedValue(undefined),
        getSkillManager: vi.fn().mockReturnValue({
          getAllSkills: vi.fn().mockReturnValue(skills),
        }),
      };
      mockLoadCliConfig.mockResolvedValue(mockConfig as unknown as Config);

      await handleList({});

      expect(stdoutWriteSpy).toHaveBeenCalledWith(
        chalk.bold('Discovered Agent Skills:') + '\n\n',
      );
      expect(stdoutWriteSpy).toHaveBeenCalledWith(
        expect.stringContaining('skill1'),
      );
      expect(stdoutWriteSpy).toHaveBeenCalledWith(
        expect.stringContaining(chalk.green('[Enabled]')),
      );
      expect(stdoutWriteSpy).toHaveBeenCalledWith(
        expect.stringContaining('skill2'),
      );
      expect(stdoutWriteSpy).toHaveBeenCalledWith(
        expect.stringContaining(chalk.red('[Disabled]')),
      );
    });

    // 【補足】組み込みスキル（isBuiltin）は既定では非表示、--all（all: true）で灰色の [Built-in] 付きで表示。
    // 途中の vi.clearAllMocks() は、1 回目の出力記録を消して 2 回目の呼び出しだけを検証するため。
    it('should filter built-in skills by default and show them with { all: true }', async () => {
      const skills = [
        {
          name: 'regular',
          description: 'desc1',
          disabled: false,
          location: '/loc1',
        },
        {
          name: 'builtin',
          description: 'desc2',
          disabled: false,
          location: '/loc2',
          isBuiltin: true,
        },
      ];
      const mockConfig = {
        initialize: vi.fn().mockResolvedValue(undefined),
        getSkillManager: vi.fn().mockReturnValue({
          getAllSkills: vi.fn().mockReturnValue(skills),
        }),
      };
      mockLoadCliConfig.mockResolvedValue(mockConfig as unknown as Config);

      // Default
      // 既定の場合（all: false）
      await handleList({ all: false });
      expect(stdoutWriteSpy).toHaveBeenCalledWith(
        expect.stringContaining('regular'),
      );
      expect(stdoutWriteSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('builtin'),
      );

      vi.clearAllMocks();

      // With all: true
      // all: true を指定した場合
      await handleList({ all: true });
      expect(stdoutWriteSpy).toHaveBeenCalledWith(
        expect.stringContaining('regular'),
      );
      expect(stdoutWriteSpy).toHaveBeenCalledWith(
        expect.stringContaining('builtin'),
      );
      expect(stdoutWriteSpy).toHaveBeenCalledWith(
        expect.stringContaining(chalk.gray(' [Built-in]')),
      );
    });

    // 【補足】Config 生成に失敗した場合、handleList は例外を握りつぶさず呼び出し元へ伝えること。
    it('should throw an error when listing fails', async () => {
      mockLoadCliConfig.mockRejectedValue(new Error('List failed'));

      await expect(handleList({})).rejects.toThrow('List failed');
    });
  });

  describe('listCommand', () => {
    it('should have correct command and describe', () => {
      const cmd = createListCommand();
      expect(cmd.name()).toBe('list');
      expect(cmd.description()).toBe('Lists discovered agent skills.');
    });
  });
});
