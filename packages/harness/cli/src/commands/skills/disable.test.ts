/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/skills/disable.ts の handleDisable() / createDisableCommand()
// （`qwen skills disable <名前>`）を検証するユニットテスト。
// スキル（エージェントが使う手順・知識のパッケージ）の無効化は、指定スコープの設定ファイルの
// skills.disabled 配列にスキル名を追加することで行う。ここでは:
//   - user / project（workspace）スコープへの追加と、表示メッセージ（設定ファイルのパス付き）
//   - 既に無効なら何も書き込まないこと
//   - --scope / -s オプションの選択肢と既定値（workspace、project は別名）
// を確認する。設定の読み込み（resolveCommandSettings。ここでは loadSettings という別名で import）はモックし、
// forScope（スコープの設定を取得）と setValue（値を書き込む）を持つ偽の設定オブジェクトを返す。
import { resolveCommandSettings as loadSettings } from '../../config/createCliSettingsService.js';
vi.mock('../../config/createCliSettingsService.js', () => ({
  resolveCommandSettings: vi.fn(),
}));
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { handleDisable, createDisableCommand } from './disable.js';
import {
  SettingScope,
  type LoadedSettings,
  type LoadableSettingScope,
} from '../../config/settings.js';
import { CONFIG_DIR } from '@qwen-code/core';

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

describe('skills disable command', () => {
  const mockLoadSettings = vi.mocked(loadSettings);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】mockSettings は LoadedSettings の必要部分だけを持つ偽物。
  // `as unknown as LoadedSettings` は「一度 unknown を経由した強制キャスト」で、
  // 型が合わない偽オブジェクトを本物の型として渡すための TypeScript の定番の書き方。
  describe('handleDisable', () => {
    // 【補足】user スコープの skills.disabled に追加され、保存先パス付きの案内が出ること。
    it('should disable an enabled skill in user scope', async () => {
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

      await handleDisable({
        name: 'skill1',
        scope: SettingScope.User as LoadableSettingScope,
      });

      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'skills.disabled',
        ['skill1'],
      );
      expect(emitFeedback).toHaveBeenCalledWith(
        'info',
        'Skill "skill1" disabled by adding it to the disabled list in user (/user/settings.json) settings.',
      );
    });

    // 【補足】project（workspace）スコープでも同様に、そのスコープの設定ファイルに書き込まれること。
    it('should disable an enabled skill in workspace scope', async () => {
      const mockSettings = {
        forScope: vi.fn().mockReturnValue({
          settings: { skills: { disabled: [] } },
          path: `/workspace/${CONFIG_DIR}/settings.json`,
        }),
        setValue: vi.fn(() => true),
      };
      mockLoadSettings.mockResolvedValue(
        mockSettings as unknown as LoadedSettings,
      );

      await handleDisable({
        name: 'skill1',
        scope: SettingScope.Project as LoadableSettingScope,
      });

      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.Project,
        'skills.disabled',
        ['skill1'],
      );
      expect(emitFeedback).toHaveBeenCalledWith(
        'info',
        `Skill "skill1" disabled by adding it to the disabled list in project (/workspace/${CONFIG_DIR}/settings.json) settings.`,
      );
    });

    // 【補足】既にリストにある場合は設定を書き換えず（不要なファイル更新を避ける）、その旨を表示すること。
    it('should log a message if the skill is already disabled', async () => {
      const mockSettings = {
        forScope: vi.fn().mockReturnValue({
          settings: { skills: { disabled: ['skill1'] } },
          path: '/user/settings.json',
        }),
        setValue: vi.fn(() => true),
      };
      vi.mocked(loadSettings).mockResolvedValue(
        mockSettings as unknown as LoadedSettings,
      );

      await handleDisable({ name: 'skill1', scope: SettingScope.User });

      expect(mockSettings.setValue).not.toHaveBeenCalled();
      expect(emitFeedback).toHaveBeenCalledWith(
        'info',
        'Skill "skill1" is already disabled.',
      );
    });
  });

  // 【補足】commander のコマンド定義（名前・説明・オプション）の検証。
  describe('disableCommand', () => {
    it('should have correct command and describe', () => {
      const cmd = createDisableCommand();
      expect(cmd.name()).toBe('disable');
      expect(cmd.description()).toBe('Disables an agent skill.');
    });

    // 【補足】--scope（短縮形 -s）の選択肢は user / workspace / project で、既定は workspace。
    // project は workspace の別名として受け付ける（mcp コマンド等とスコープ名をそろえるため【推測】）。
    // argChoices は commander の .choices() で設定された許容値の一覧。
    it('should accept the project alias while defaulting to workspace', () => {
      const cmd = createDisableCommand();
      const scopeOption = cmd.options.find((o) => o.long === '--scope');
      expect(scopeOption?.short).toBe('-s');
      expect(scopeOption?.argChoices).toEqual([
        'user',
        'workspace',
        'project',
      ]);
      expect(scopeOption?.defaultValue).toBe('workspace');
    });
  });
});
