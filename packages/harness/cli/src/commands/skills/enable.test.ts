/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/skills/enable.ts の handleEnable() / createEnableCommand()
// （`qwen skills enable <名前>`）を検証するユニットテスト。
// 有効化は disable の逆で、skills.disabled 配列からスキル名を取り除く。ただし disable と違い
// スコープを指定せず、スキル名が載っている「すべてのスコープ」から取り除く点が特徴。
// （どこか 1 か所でも残っていると無効のままになるため。）
// 設定読み込みはモックし、forScope のスコープごとの戻り値でファイル内容を再現する。
import { resolveCommandSettings as loadSettings } from '../../config/createCliSettingsService.js';
vi.mock('../../config/createCliSettingsService.js', () => ({
  resolveCommandSettings: vi.fn(),
}));
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { handleEnable, createEnableCommand } from './enable.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';

// 【補足】利用者向けメッセージは core の coreEvents.emitFeedback(重要度, 文言) で出力される。
// test-utils/mockCoreFeedback.ts の補助関数でそれをスパイ（emitFeedback）に差し替え、
// ANSI 色コードを除いた平文で「何が表示されたか」を検証できるようにする。
// vi.hoisted に async 関数を渡してトップレベル await しているのは、vi.mock より先に
// 動的 import でヘルパーを読み込む必要があるため（ESM のトップレベル await）。
const { emitFeedback, coreEvents } = await vi.hoisted(async () => {
  const { createMockCoreFeedback } = await import(
    '../../test-utils/mockCoreFeedback.js'
  );
  return createMockCoreFeedback({ stripAnsi: true });
});

// 【補足】core は本物を使い、coreEvents.emitFeedback だけを上のスパイに置き換える。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const { withMockCoreFeedback } = await import(
    '../../test-utils/mockCoreFeedback.js'
  );
  return withMockCoreFeedback(
    await importOriginal<typeof import('@qwen-code/core')>(),
    coreEvents,
  );
});

// 【補足】settings.js は本物を使い、loadSettings と、スコープが読み書き可能か判定する
// isLoadableSettingScope（User / Project だけ true）を差し替える部分モック。
vi.mock('../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/settings.js')>();
  return {
    ...actual,
    loadSettings: vi.fn(),
    isLoadableSettingScope: vi.fn((s) => s === 'User' || s === 'Project'),
  };
});

vi.mock('../../utils/exitCli.js', () => ({
  exitCli: vi.fn(),
}));

describe('skills enable command', () => {
  const mockLoadSettings = vi.mocked(loadSettings);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】`as unknown as LoadedSettings` は、必要なメソッドだけ持つ偽オブジェクトを
  // 本物の型として渡すための強制キャスト（unknown を経由しないと型エラーになる）。
  describe('handleEnable', () => {
    // 【補足】user スコープだけに載っている場合、そこから取り除いて空配列を書き込むこと。
    // メッセージには user と project の両方が挙がる（utils/skillSettings.ts の enableSkill が
    // 書き込み可能な全スコープを処理対象にするため【推測】）。
    it('should enable a disabled skill in user scope', async () => {
      const mockSettings = {
        forScope: vi.fn().mockImplementation((scope) => {
          if (scope === SettingScope.User) {
            return {
              settings: { skills: { disabled: ['skill1'] } },
              path: '/user/settings.json',
            };
          }
          return { settings: {}, path: '/workspace/settings.json' };
        }),
        setValue: vi.fn(() => true),
      };
      mockLoadSettings.mockResolvedValue(
        mockSettings as unknown as LoadedSettings,
      );

      await handleEnable({ name: 'skill1' });

      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'skills.disabled',
        [],
      );
      expect(emitFeedback).toHaveBeenCalledWith(
        'info',
        'Skill "skill1" enabled by removing it from the disabled list in user (/user/settings.json) and project (/workspace/settings.json) settings.',
      );
    });

    // 【補足】user と project の両方に載っている場合、両方のスコープで書き換えること。
    it('should enable a skill across multiple scopes', async () => {
      const mockSettings = {
        forScope: vi.fn().mockImplementation((scope) => {
          if (scope === SettingScope.User) {
            return {
              settings: { skills: { disabled: ['skill1'] } },
              path: '/user/settings.json',
            };
          }
          if (scope === SettingScope.Project) {
            return {
              settings: { skills: { disabled: ['skill1'] } },
              path: '/workspace/settings.json',
            };
          }
          return { settings: {}, path: '' };
        }),
        setValue: vi.fn(() => true),
      };
      mockLoadSettings.mockResolvedValue(
        mockSettings as unknown as LoadedSettings,
      );

      await handleEnable({ name: 'skill1' });

      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'skills.disabled',
        [],
      );
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.Project,
        'skills.disabled',
        [],
      );
      expect(emitFeedback).toHaveBeenCalledWith(
        'info',
        'Skill "skill1" enabled by removing it from the disabled list in project (/workspace/settings.json) and user (/user/settings.json) settings.',
      );
    });

    // 【補足】どのスコープにも載っていなければ書き込まず、既に有効である旨を表示すること。
    it('should log a message if the skill is already enabled', async () => {
      const mockSettings = {
        forScope: vi.fn().mockReturnValue({
          settings: { skills: { disabled: [] } },
          path: '/user/settings.json',
        }),
        setValue: vi.fn(() => true),
      };
      mockLoadSettings.mockResolvedValue(
        mockSettings as unknown as LoadedSettings,
      );

      await handleEnable({ name: 'skill1' });

      expect(mockSettings.setValue).not.toHaveBeenCalled();
      expect(emitFeedback).toHaveBeenCalledWith(
        'info',
        'Skill "skill1" is already enabled.',
      );
    });
  });

  // 【補足】commander のコマンド定義（名前・説明）の検証。
  describe('enableCommand', () => {
    it('should have correct command and describe', () => {
      const cmd = createEnableCommand();
      expect(cmd.name()).toBe('enable');
      expect(cmd.description()).toBe('Enables an agent skill.');
    });
  });
});
