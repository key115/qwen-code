/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /language コマンド（languageCommand.ts）と、LLM 出力言語ファイルを作る
// initializeLlmOutputLanguage()（i18n/languageUtils.ts）の単体テスト。
// /language には 2 種類の「言語」がある:
// - ui: CLI の画面表示の言語（general.language 設定。i18n.setLanguageAsync で切り替え、コマンド一覧も再読み込み）
// - output: モデル（LLM）が応答に使う言語（general.outputLanguage 設定）。~/.qwen/output-language.md という
//   ルールファイルに書き出し、それがメモリ（システムプロンプトに含めるユーザー指示）として読み込まれる
// スコープ指定 --global（ユーザー設定）/ --project（ワークスペース設定。信頼済みフォルダのみ）も検証する。
// i18n・設定・fs・Storage はモックにしており、実ファイルには書き込まない。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import { type CommandContext, CommandKind } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import type { LoadedSettings } from '../../config/settings.js';

// Mock i18n module
// i18n モジュールをモックする
// 【補足】ロケールコード（zh, ja 等）→ 言語名の変換表だけ簡易的に持たせ、t() はキーをそのまま返す。
vi.mock('../../i18n/index.js', () => ({
  setLanguageAsync: vi.fn().mockResolvedValue(undefined),
  getCurrentLanguage: vi.fn().mockReturnValue('en'),
  detectSystemLanguage: vi.fn().mockReturnValue('en'),
  getLanguageNameFromLocale: vi.fn((locale: string) => {
    const map: Record<string, string> = {
      zh: 'Chinese',
      en: 'English',
      ru: 'Russian',
      de: 'German',
      ja: 'Japanese',
      pt: 'Portuguese',
    };
    return map[locale] || 'English';
  }),
  t: vi.fn((key: string) => key),
}));

// Mock settings module to avoid Storage side effect
// Storage の副作用を避けるため settings モジュールをモックする（SettingScope の定数だけ用意する）
vi.mock('../../config/settings.js', () => ({
  SettingScope: {
    User: 'user',
    Workspace: 'workspace',
    Default: 'default',
  },
}));

// Mock fs module
// fs モジュールをモックする（名前付き export と default export の両方）
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    mkdirSync: vi.fn(),
    default: {
      ...actual,
      existsSync: vi.fn(),
      readFileSync: vi.fn(),
      writeFileSync: vi.fn(),
      mkdirSync: vi.fn(),
    },
  };
});

// Mock Storage from core
// core の Storage をモックする（グローバル設定ディレクトリを /mock/.qwen に固定）
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    Storage: {
      getGlobalQwenDir: vi.fn().mockReturnValue('/mock/.qwen'),
      getGlobalSettingsPath: vi
        .fn()
        .mockReturnValue('/mock/.qwen/settings.json'),
    },
  };
});

// Import modules after mocking
// モックを定義した後でモジュールを import する
// 【補足】vi.mock は巻き上げられるので順序は本来関係ないが、意図を明示するためにこの位置に置いている。
import * as i18n from '../../i18n/index.js';
import { SUPPORTED_LANGUAGES } from '../../i18n/languages.js';
import { languageCommand } from './languageCommand.js';
import {
  initializeLlmOutputLanguage,
  writeOutputLanguageFile,
} from '../../i18n/languageUtils.js';

describe('languageCommand', () => {
  let mockContext: CommandContext;

  // 【補足】毎回、Config（モデル名・出力言語ファイルのパス）と設定（setValue / setValues）のモックを作り直す。
  beforeEach(() => {
    vi.clearAllMocks();
    mockContext = createMockCommandContext({
      services: {
        config: {
          getModel: vi.fn().mockReturnValue('test-model'),
          getOutputLanguageFilePath: vi.fn().mockReturnValue(undefined),
          setOutputLanguageFilePath: vi.fn(),
        },
        settings: {
          merged: {},
          setValue: vi.fn(),
          setValues: vi.fn(),
        },
      },
    });

    // Reset i18n mocks
    // i18n のモックをリセットする（t() は {{name}} 形式のプレースホルダを置換する実装に戻す）
    vi.mocked(i18n.getCurrentLanguage).mockReturnValue('en');
    vi.mocked(i18n.t).mockImplementation(
      (key: string, params?: Record<string, string>) => {
        if (!params) {
          return key;
        }
        return Object.entries(params).reduce(
          (result, [name, value]) => result.replace(`{{${name}}}`, value ?? ''),
          key,
        );
      },
    );

    // Reset fs mocks
    // fs のモックをリセットする（既定ではファイルは存在しない）
    vi.mocked(fs.existsSync).mockReturnValue(false);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // コマンドの名前・説明・種別・サブコマンド（ui / output）の定義を確認するグループ。
  describe('command metadata', () => {
    it('should have the correct name', () => {
      expect(languageCommand.name).toBe('language');
    });

    it('should have a description', () => {
      expect(languageCommand.description).toBeDefined();
      expect(typeof languageCommand.description).toBe('string');
    });

    it('should be a built-in command', () => {
      expect(languageCommand.kind).toBe(CommandKind.BUILT_IN);
    });

    it('should have subcommands', () => {
      expect(languageCommand.subCommands).toBeDefined();
      expect(languageCommand.subCommands?.length).toBe(2);
    });

    it('should have ui and output subcommands', () => {
      const subCommandNames = languageCommand.subCommands?.map((c) => c.name);
      expect(subCommandNames).toContain('ui');
      expect(subCommandNames).toContain('output');
    });
  });

  // 引数なしで /language を実行したとき、現在の設定と使い方を表示するグループ。
  describe('main command action - no arguments', () => {
    it('should show current language settings when no arguments provided', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Current UI language:'),
      });
    });

    it('should show available subcommands in help', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('/language ui'),
      });
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('/language output'),
      });
    });

    it('should show LLM output language when explicitly set', async () => {
      // Set the outputLanguage setting explicitly
      // outputLanguage 設定を明示的に設定する
      mockContext.services.settings = {
        ...mockContext.services.settings,
        merged: { general: { outputLanguage: 'Chinese' } },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      // Make t() function handle interpolation for this test
      // このテストでは t() に {{lang}} の補間を行わせる
      vi.mocked(i18n.t).mockImplementation(
        (key: string, params?: Record<string, string>) => {
          if (params && key.includes('{{lang}}')) {
            return key.replace('{{lang}}', params['lang'] || '');
          }
          return key;
        },
      );

      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Current UI language:'),
      });
      // Verify it shows "Chinese" for the explicitly set language
      // 明示的に設定された言語として "Chinese" が表示されることを確認する
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Chinese'),
      });
    });

    // 【補足】出力言語が auto（ユーザーの入力と同じ言語で応答する）の場合、検出した固定言語ではなく
    // 「Auto (follow user input)」と表示すること。
    it('should show same-language mode when output language is auto', async () => {
      // Set the outputLanguage setting to 'auto'
      // outputLanguage 設定を 'auto' にする
      mockContext.services.settings = {
        ...mockContext.services.settings,
        merged: { general: { outputLanguage: 'auto' } },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;
      vi.mocked(i18n.t).mockImplementation(
        (key: string, params?: Record<string, string>) => {
          if (params && key.includes('{{lang}}')) {
            return key.replace('{{lang}}', params['lang'] || '');
          }
          return key;
        },
      );

      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, '');

      // Verify it shows the dynamic auto mode instead of a detected fixed language.
      // 検出された固定の言語ではなく、動的な auto モードが表示されることを確認する。
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Auto (follow user input)'),
      });
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.not.stringContaining('Chinese'),
      });
    });
  });

  // Config が無い場合のエラー。
  describe('main command action - config not available', () => {
    it('should return error when config is null', async () => {
      mockContext.services.config = null;

      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Configuration not available'),
      });
    });
  });

  // /language ui（画面表示の言語）サブコマンドのグループ。
  describe('/language ui subcommand', () => {
    it('should show help when no language argument provided', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'ui');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Usage: /language ui'),
      });
    });

    // 【補足】UI 言語を変えると、i18n の言語切り替え・設定の保存・コマンド一覧の再読み込み（説明文が翻訳されるため）が行われること。
    // 以降のテストは en-US / english / zh-CN / chinese などの表記ゆれが同じ言語に正規化されることを確認する。
    it('should set English with "en"', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'ui en');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('en');
      expect(mockContext.services.settings.setValue).toHaveBeenCalled();
      expect(mockContext.ui.reloadCommands).toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    it('should set English with "en-US"', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'ui en-US');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('en');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    it('should set English with "english"', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'ui english');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('en');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    it('should set Chinese with "zh"', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'ui zh');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('zh');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    it('should set Chinese with "zh-CN"', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'ui zh-CN');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('zh');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    it('should set Chinese with "chinese"', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'ui chinese');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('zh');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    // 未対応の言語名はエラーにし、言語を切り替えないこと。
    it('should return error for invalid language', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'ui invalid');

      expect(i18n.setLanguageAsync).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Invalid language'),
      });
    });

    // 【補足】既定ではユーザースコープに保存すること。throwOnWriteFailure: true は書き込み失敗時に例外を投げさせるオプションで、
    // 失敗を握りつぶさずにユーザーへ報告するため。
    it('should persist setting to user scope', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      await languageCommand.action(mockContext, 'ui en');

      expect(mockContext.services.settings.setValue).toHaveBeenCalledWith(
        expect.anything(), // SettingScope.User（ユーザースコープ）
        'general.language',
        'en',
        undefined,
        { throwOnWriteFailure: true },
      );
    });

    // --global を付けるとユーザースコープに保存すること。
    it('persists to user scope with --global', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      await languageCommand.action(mockContext, 'ui en --global');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('en');
      expect(mockContext.services.settings.setValue).toHaveBeenCalledWith(
        'user',
        'general.language',
        'en',
        undefined,
        { throwOnWriteFailure: true },
      );
    });

    // 信頼済みフォルダで --project を付けるとワークスペーススコープに保存すること。
    it('persists to workspace scope with --project when trusted', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }
      (mockContext.services.settings as { isTrusted?: boolean }).isTrusted =
        true;

      await languageCommand.action(mockContext, 'ui zh --project');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('zh');
      expect(mockContext.services.settings.setValue).toHaveBeenCalledWith(
        'workspace',
        'general.language',
        'zh',
        undefined,
        { throwOnWriteFailure: true },
      );
    });

    // 【補足】未信頼フォルダでは --project を拒否し、言語も切り替えないこと（未信頼のワークスペース設定は読み込まれないため、保存しても意味がない）【推測】。
    it('rejects --project in an untrusted workspace without persisting', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }
      (mockContext.services.settings as { isTrusted?: boolean }).isTrusted =
        false;

      const result = await languageCommand.action(
        mockContext,
        'ui en --project',
      );

      expect(i18n.setLanguageAsync).not.toHaveBeenCalled();
      expect(mockContext.services.settings.setValue).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        messageType: 'error',
        content: expect.stringContaining('untrusted'),
      });
    });

    // 実行ポリシーでワークスペース設定の書き込みが禁止されていれば --project を拒否すること。
    it('rejects --project when workspace settings writes are disabled', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }
      mockContext.executionPolicy = {
        allowSessionReset: false,
        allowWorkspaceSettingsWrite: false,
        persistModelSelection: false,
        blockedBuiltinCommandNames: [],
      };

      const result = await languageCommand.action(
        mockContext,
        'ui en --project',
      );

      expect(i18n.setLanguageAsync).not.toHaveBeenCalled();
      expect(mockContext.services.settings.setValue).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        messageType: 'error',
        content: expect.stringContaining('not available'),
      });
    });

    // --project と --global の同時指定はエラーにすること。
    it('rejects using both --project and --global together', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(
        mockContext,
        'ui en --project --global',
      );

      expect(i18n.setLanguageAsync).not.toHaveBeenCalled();
      expect(mockContext.services.settings.setValue).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        messageType: 'error',
        content: expect.stringContaining('Cannot use both'),
      });
    });
  });

  // /language output（LLM の応答言語）サブコマンドのグループ。
  describe('/language output subcommand', () => {
    it('should show help when no language argument provided', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'output');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Usage: /language output'),
      });
    });

    // 【補足】出力言語を設定に保存し、初回作成時は出力言語ファイルのパスを Config に登録すること。
    it('should save LLM output language setting', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(
        mockContext,
        'output Chinese',
      );

      // Verify the setting was persisted.
      // 設定が保存されたことを確認する。
      expect(mockContext.services.settings?.setValue).toHaveBeenCalledWith(
        expect.anything(), // SettingScope.User（ユーザースコープ）
        'general.outputLanguage',
        'Chinese',
      );
      // Verify path registration on first-time creation (getOutputLanguageFilePath returned undefined)
      // 初回作成時（getOutputLanguageFilePath が undefined を返した場合）にパスが登録されることを確認する
      expect(
        (mockContext.services.config as unknown as Record<string, unknown>)[
          'setOutputLanguageFilePath'
        ],
      ).toHaveBeenCalledWith(expect.any(String));
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('LLM output language set to'),
      });
    });

    // 【補足】auto を指定したとき、コマンド全体の流れを通しても auto のまま保存され、ルールファイルにも
    // 「ユーザーの入力と同じ言語で応答する」と書かれること（システム言語を検出して固定言語に置き換えない）。
    it('should preserve auto through the full output command path', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const refreshHierarchicalMemory = vi.fn().mockResolvedValue(undefined);
      const refreshSystemInstruction = vi.fn().mockResolvedValue(undefined);
      const getLlmClient = vi
        .fn()
        .mockReturnValue({ refreshSystemInstruction });
      (
        mockContext.services as unknown as {
          config: Record<string, unknown>;
        }
      ).config = {
        getModel: vi.fn().mockReturnValue('test-model'),
        getOutputLanguageFilePath: vi.fn().mockReturnValue(undefined),
        setOutputLanguageFilePath: vi.fn(),
        refreshHierarchicalMemory,
        getLlmClient,
      };

      const result = await languageCommand.action(mockContext, 'output auto');

      expect(mockContext.services.settings?.setValue).toHaveBeenCalledWith(
        expect.anything(),
        'general.outputLanguage',
        'auto',
      );
      const writtenContent = vi.mocked(fs.writeFileSync).mock
        .calls[0][1] as string;
      expect(writtenContent).toContain('# Output language preference: auto');
      expect(writtenContent).toContain(
        "Respond in the same language as the user's input.",
      );
      expect(writtenContent).not.toContain('Chinese');
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'LLM output language set to Auto (follow user input)',
      });
    });

    // 【補足】出力言語を変えたら、再起動なしで実行中のセッションに反映すること。手順:
    // 1. refreshHierarchicalMemory(): QWEN.md や出力言語ファイルなどのメモリを読み直す
    // 2. getLlmClient().refreshSystemInstruction(): 読み直したメモリでシステムプロンプトを作り直す
    // この順序が逆だと古い内容でプロンプトが作られるため、呼び出し順も検証している。
    it('should apply the new output language to the running session without requiring a restart', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const refreshHierarchicalMemory = vi.fn().mockResolvedValue(undefined);
      const refreshSystemInstruction = vi.fn().mockResolvedValue(undefined);
      const getLlmClient = vi
        .fn()
        .mockReturnValue({ refreshSystemInstruction });
      (
        mockContext.services as unknown as {
          config: Record<string, unknown>;
        }
      ).config = {
        getModel: vi.fn().mockReturnValue('test-model'),
        getOutputLanguageFilePath: vi.fn().mockReturnValue(undefined),
        setOutputLanguageFilePath: vi.fn(),
        refreshHierarchicalMemory,
        getLlmClient,
      };

      const result = await languageCommand.action(
        mockContext,
        'output Japanese',
      );

      expect(refreshHierarchicalMemory).toHaveBeenCalledTimes(1);
      expect(getLlmClient).toHaveBeenCalledTimes(1);
      expect(refreshSystemInstruction).toHaveBeenCalledTimes(1);
      // Memory MUST be refreshed before the system instruction is rebuilt;
      // otherwise the new instruction would be built from stale userMemory
      // and the language switch would silently fail to take effect.
      // 日本語
      // メモリは必ずシステム指示（system instruction）の再構築より前に更新しなければならない。そうしないと、
      // 新しい指示が古い userMemory から作られてしまい、言語の切り替えが黙って反映されないことになる。
      const memoryOrder = refreshHierarchicalMemory.mock.invocationCallOrder[0];
      const instructionOrder =
        refreshSystemInstruction.mock.invocationCallOrder[0];
      expect(memoryOrder).toBeLessThan(instructionOrder);
      // The success message no longer asks the user to restart.
      // 成功メッセージで再起動を促さなくなったこと。
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.not.stringContaining('restart'),
      });
    });

    // 【補足】実行中のセッションへの反映に失敗しても、設定の保存はできているので成功として報告すること。
    it('should still report success when applying to the running session fails', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const refreshHierarchicalMemory = vi
        .fn()
        .mockRejectedValue(new Error('boom'));
      (
        mockContext.services as unknown as {
          config: Record<string, unknown>;
        }
      ).config = {
        getModel: vi.fn().mockReturnValue('test-model'),
        getOutputLanguageFilePath: vi.fn().mockReturnValue(undefined),
        setOutputLanguageFilePath: vi.fn(),
        refreshHierarchicalMemory,
        // No getLlmClient — refreshSystemInstruction must not be reached.
        // getLlmClient を用意しない — refreshSystemInstruction まで到達してはならない。
      };

      const result = await languageCommand.action(mockContext, 'output Korean');

      // The setting was still persisted; the user-facing message reports
      // success and does not surface the in-session refresh failure.
      // 日本語
      // 設定は保存されている。ユーザー向けメッセージは成功を伝え、セッション内の再読み込み失敗は表に出さない。
      expect(mockContext.services.settings?.setValue).toHaveBeenCalledWith(
        expect.anything(),
        'general.outputLanguage',
        'Korean',
      );
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('LLM output language set to'),
      });
    });

    // 【補足】ここから数件は、ロケールコードや小文字の言語名が正式な言語名（Russian, English, German）に正規化されて保存されることを確認する。
    it('should normalize locale code "ru" to "Russian"', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      await languageCommand.action(mockContext, 'output ru');

      // Verify setting was saved with normalized value
      // 正規化された値で設定が保存されたことを確認する
      expect(mockContext.services.settings?.setValue).toHaveBeenCalledWith(
        expect.anything(),
        'general.outputLanguage',
        'Russian',
      );
    });

    it('should normalize output language name "english" to "English"', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      await languageCommand.action(mockContext, 'output english');

      expect(mockContext.services.settings?.setValue).toHaveBeenCalledWith(
        expect.anything(),
        'general.outputLanguage',
        'English',
      );
    });

    it('should normalize locale code "de" to "German"', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      await languageCommand.action(mockContext, 'output de');

      // Verify setting was saved with normalized value
      // 正規化された値で設定が保存されたことを確認する
      expect(mockContext.services.settings?.setValue).toHaveBeenCalledWith(
        expect.anything(),
        'general.outputLanguage',
        'German',
      );
    });

    // 有効な引数なら設定を保存し、成功を報告すること（変換表に無い Spanish も自由入力として受け付ける）。
    it('should save the setting and report success on a valid argument', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(
        mockContext,
        'output Spanish',
      );

      // Verify setting was saved
      // 設定が保存されたことを確認する
      expect(mockContext.services.settings?.setValue).toHaveBeenCalledWith(
        expect.anything(),
        'general.outputLanguage',
        'Spanish',
      );
      // Verify success message (no error about file generation)
      // 成功メッセージであること（ファイル生成に関するエラーが出ていないこと）を確認する
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('LLM output language set to'),
      });
    });
  });
  // 【補足】後方互換: サブコマンド名を付けずに /language zh のように言語を直接指定すると、UI 言語の変更として扱うこと。
  describe('backward compatibility - direct language arguments', () => {
    it('should set Chinese with direct "zh" argument', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'zh');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('zh');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    it('should set English with direct "en" argument', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'en');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('en');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    it('should return error for unknown direct argument', async () => {
      if (!languageCommand.action) {
        throw new Error('The language command must have an action.');
      }

      const result = await languageCommand.action(mockContext, 'unknown');

      expect(i18n.setLanguageAsync).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Invalid command'),
      });
    });
  });

  // ui サブコマンドのオブジェクト自体（メタデータと、対応言語ごとのネストしたサブコマンド）を検証する。
  describe('ui subcommand object', () => {
    const uiSubcommand = languageCommand.subCommands?.find(
      (c) => c.name === 'ui',
    );

    it('should have correct metadata', () => {
      expect(uiSubcommand).toBeDefined();
      expect(uiSubcommand?.name).toBe('ui');
      expect(uiSubcommand?.kind).toBe(CommandKind.BUILT_IN);
    });

    it('should have nested language subcommands', () => {
      const nestedNames = uiSubcommand?.subCommands?.map((c) => c.name);
      for (const lang of SUPPORTED_LANGUAGES) {
        expect(nestedNames).toContain(lang.id);
      }
    });

    it('should have action that sets language', async () => {
      if (!uiSubcommand?.action) {
        throw new Error('UI subcommand must have an action.');
      }

      const result = await uiSubcommand.action(mockContext, 'en');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('en');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });
  });

  // output サブコマンドのオブジェクトを直接呼び出して検証する。
  describe('output subcommand object', () => {
    const outputSubcommand = languageCommand.subCommands?.find(
      (c) => c.name === 'output',
    );

    it('should have correct metadata', () => {
      expect(outputSubcommand).toBeDefined();
      expect(outputSubcommand?.name).toBe('output');
      expect(outputSubcommand?.kind).toBe(CommandKind.BUILT_IN);
    });

    it('should have action that saves setting', async () => {
      if (!outputSubcommand?.action) {
        throw new Error('Output subcommand must have an action.');
      }

      const result = await outputSubcommand.action(mockContext, 'French');

      // Verify the setting was persisted.
      // 設定が保存されたことを確認する。
      expect(mockContext.services.settings?.setValue).toHaveBeenCalledWith(
        expect.anything(),
        'general.outputLanguage',
        'French',
      );
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('LLM output language set to'),
      });
    });
  });

  // 【補足】/language ui zh-CN のような、言語ごとのネストしたサブコマンドのグループ。
  // 補完候補として表示するため、SUPPORTED_LANGUAGES の各言語がサブコマンドとして登録されている。
  describe('nested ui language subcommands', () => {
    const uiSubcommand = languageCommand.subCommands?.find(
      (c) => c.name === 'ui',
    );
    const zhCNSubcommand = uiSubcommand?.subCommands?.find(
      (c) => c.name === 'zh-CN',
    );
    const enUSSubcommand = uiSubcommand?.subCommands?.find(
      (c) => c.name === 'en-US',
    );
    const deDESubcommand = uiSubcommand?.subCommands?.find(
      (c) => c.name === 'de-DE',
    );

    it('zh-CN action should set Chinese', async () => {
      if (!zhCNSubcommand?.action) {
        throw new Error('zh-CN subcommand must have an action.');
      }

      const result = await zhCNSubcommand.action(mockContext, '');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('zh');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    it('en-US action should set English', async () => {
      if (!enUSSubcommand?.action) {
        throw new Error('en-US subcommand must have an action.');
      }

      const result = await enUSSubcommand.action(mockContext, '');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('en');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    it('de-DE action should set German', async () => {
      if (!deDESubcommand?.action) {
        throw new Error('de-DE subcommand must have an action.');
      }

      const result = await deDESubcommand.action(mockContext, '');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('de');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    const jaJPSubcommand = uiSubcommand?.subCommands?.find(
      (c) => c.name === 'ja-JP',
    );
    it('ja-JP action should set Japanese', async () => {
      if (!jaJPSubcommand?.action) {
        throw new Error('ja-JP subcommand must have an action.');
      }

      const result = await jaJPSubcommand.action(mockContext, '');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('ja');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    // ネストしたサブコマンドは言語を引数に取らないので、余分な引数はエラーにすること。
    it('should reject extra arguments', async () => {
      if (!zhCNSubcommand?.action) {
        throw new Error('zh-CN subcommand must have an action.');
      }

      const result = await zhCNSubcommand.action(mockContext, 'extra args');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('do not accept additional arguments'),
      });
    });

    // Regression for #8592: the web-shell settings panel switches language
    // via `/language ui <id> --global|--project`, and the router descends
    // into these nested subcommands, so scope flags must not be rejected.
    // 日本語
    // #8592 の回帰テスト: web-shell の設定パネルは `/language ui <id> --global|--project` で言語を切り替え、
    // ルーターはこのネストしたサブコマンドまで降りてくる。そのためスコープ指定フラグを拒否してはならない。
    it('zh-CN action should accept --global and persist to user scope', async () => {
      if (!zhCNSubcommand?.action) {
        throw new Error('zh-CN subcommand must have an action.');
      }

      const result = await zhCNSubcommand.action(mockContext, '--global');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('zh');
      expect(mockContext.services.settings.setValue).toHaveBeenCalledWith(
        'user',
        'general.language',
        'zh',
        undefined,
        { throwOnWriteFailure: true },
      );
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    it('zh-CN action should accept --project and persist to workspace scope when trusted', async () => {
      if (!zhCNSubcommand?.action) {
        throw new Error('zh-CN subcommand must have an action.');
      }
      (mockContext.services.settings as { isTrusted?: boolean }).isTrusted =
        true;

      const result = await zhCNSubcommand.action(mockContext, '--project');

      expect(i18n.setLanguageAsync).toHaveBeenCalledWith('zh');
      expect(mockContext.services.settings.setValue).toHaveBeenCalledWith(
        'workspace',
        'general.language',
        'zh',
        undefined,
        { throwOnWriteFailure: true },
      );
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('UI language changed'),
      });
    });

    // 【補足】ワークスペース設定への保存が失敗（EACCES: 権限エラー）したら、言語を切り替えずエラーを報告すること。
    // 保存→切り替えの順にすることで、保存できない設定が画面にだけ反映される食い違いを防ぐ。
    it('reports a workspace persistence failure without changing the language', async () => {
      if (!zhCNSubcommand?.action) {
        throw new Error('zh-CN subcommand must have an action.');
      }
      (mockContext.services.settings as { isTrusted?: boolean }).isTrusted =
        true;
      vi.mocked(mockContext.services.settings.setValue).mockImplementation(
        () => {
          throw new Error('EACCES');
        },
      );

      const result = await zhCNSubcommand.action(mockContext, '--project');

      expect(i18n.setLanguageAsync).not.toHaveBeenCalled();
      expect(mockContext.ui.reloadCommands).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        messageType: 'error',
        content: expect.stringContaining('EACCES'),
      });
    });

    it('zh-CN action should reject --project in an untrusted workspace without persisting', async () => {
      if (!zhCNSubcommand?.action) {
        throw new Error('zh-CN subcommand must have an action.');
      }
      (mockContext.services.settings as { isTrusted?: boolean }).isTrusted =
        false;

      const result = await zhCNSubcommand.action(mockContext, '--project');

      expect(i18n.setLanguageAsync).not.toHaveBeenCalled();
      expect(mockContext.services.settings.setValue).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        messageType: 'error',
        content: expect.stringContaining('untrusted'),
      });
    });

    it('zh-CN action should reject using both --project and --global together', async () => {
      if (!zhCNSubcommand?.action) {
        throw new Error('zh-CN subcommand must have an action.');
      }

      const result = await zhCNSubcommand.action(
        mockContext,
        '--project --global',
      );

      expect(i18n.setLanguageAsync).not.toHaveBeenCalled();
      expect(mockContext.services.settings.setValue).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        messageType: 'error',
        content: expect.stringContaining('Cannot use both'),
      });
    });

    it('zh-CN action should still reject extra arguments after a scope flag', async () => {
      if (!zhCNSubcommand?.action) {
        throw new Error('zh-CN subcommand must have an action.');
      }

      const result = await zhCNSubcommand.action(mockContext, '--global extra');

      expect(i18n.setLanguageAsync).not.toHaveBeenCalled();
      expect(mockContext.services.settings.setValue).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('do not accept additional arguments'),
      });
    });
  });

  // 【補足】起動時に呼ばれる initializeLlmOutputLanguage() のグループ。出力言語ルールファイル（output-language.md）が
  // 無ければ作成し、ユーザーが既に持っているファイルは原則として上書きしないことを確認する。
  describe('initializeLlmOutputLanguage', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.mkdirSync).mockImplementation(() => undefined);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(fs.readFileSync).mockImplementation(() => '');
    });

    // ファイルが無ければ作成し、既定では「ユーザーの入力と同じ言語で応答する」内容にすること（システム言語は検出しない）。
    it('should create file when it does not exist', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(i18n.detectSystemLanguage).mockReturnValue('en');

      initializeLlmOutputLanguage();

      expect(fs.mkdirSync).toHaveBeenCalled();
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining(
          "Respond in the same language as the user's input.",
        ),
        'utf-8',
      );
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    // 既存ファイルの内容が解決後の言語と一致していれば上書きしないこと。
    it('should NOT overwrite existing file when content matches resolved language', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(i18n.detectSystemLanguage).mockReturnValue('en');
      vi.mocked(fs.readFileSync).mockReturnValue(
        `# Output language preference: English
<!-- qwen-code:llm-output-language: English -->
`,
      );

      initializeLlmOutputLanguage();

      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    // 出力言語の設定と異なっていても、既存ファイルは上書きしないこと。
    it('should NOT overwrite existing file even when output language setting differs', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        `# Output language preference: English
<!-- qwen-code:llm-output-language: English -->
`,
      );

      initializeLlmOutputLanguage('Japanese');

      // Should NOT overwrite - user's existing file takes precedence
      // 上書きしないこと — ユーザーが既に持っているファイルを優先する
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    // auto 設定は「同じ言語で応答する」モードとして保持すること。
    it('should preserve auto setting as same-language mode', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(i18n.detectSystemLanguage).mockReturnValue('zh');

      initializeLlmOutputLanguage('auto');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining(
          "Respond in the same language as the user's input.",
        ),
        'utf-8',
      );
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    // 【補足】以前に自動生成された固定言語（Chinese）のファイルがあり、設定が明示的に auto なら、auto 用の内容に移行（上書き）すること。
    // 自動生成ファイルには <!-- qwen-code:llm-output-language: ... --> の目印があり、ユーザーが手書きしたファイルと区別できる。
    it('should migrate an existing generated fixed-language file when setting is explicitly auto', () => {
      writeOutputLanguageFile('Chinese');
      const generatedFixedLanguageContent = vi.mocked(fs.writeFileSync).mock
        .calls[0][1] as string;
      vi.mocked(fs.writeFileSync).mockClear();

      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(generatedFixedLanguageContent);

      initializeLlmOutputLanguage('auto');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining(
          "Respond in the same language as the user's input.",
        ),
        'utf-8',
      );
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    // 【補足】以降は、ロケールコード（zh, ru, de, ja, pt）が言語名に正規化され、その言語のルールファイルが作られることを確認する。
    it('should normalize Chinese locale and create Chinese rule file', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      initializeLlmOutputLanguage('zh');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining('Chinese'),
        'utf-8',
      );
    });

    it('should normalize Russian locale and create Russian rule file', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      initializeLlmOutputLanguage('ru');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining('Russian'),
        'utf-8',
      );
    });

    it('should normalize German locale and create German rule file', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      initializeLlmOutputLanguage('de');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining('German'),
        'utf-8',
      );
    });

    it('should normalize Japanese locale and create Japanese rule file', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      initializeLlmOutputLanguage('ja');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining('Japanese'),
        'utf-8',
      );
    });

    it('should normalize Portuguese locale and create Portuguese rule file', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      initializeLlmOutputLanguage('pt');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining('Portuguese'),
        'utf-8',
      );
    });
  });
});
