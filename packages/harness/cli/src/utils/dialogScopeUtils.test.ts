/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SettingScope, type LoadedSettings } from '../config/settings.js';
import {
  getScopeItems,
  getScopeMessageForSetting,
} from './dialogScopeUtils.js';
import { isInSettingsScope } from './settingsUtils.js';

// 【補足】このファイルの役割: dialogScopeUtils.ts（設定ダイアログで User / Project スコープを
// 選ぶ UI 向けの補助関数群）のテスト。
//   - getScopeItems(): ラジオボタン用の「ラベル + 値」の一覧
//   - getScopeMessageForSetting(): 他のスコープでも同じ設定が変更されているときの注記
//     （例: "(Modified in Project)"）。Project は User を上書きするので、利用者に気付かせる目的。
// settings モジュールはスコープ定義だけの軽いモックに置き換え、isInSettingsScope の戻り値を
// テストごとに制御できるよう vi.fn() にしている。

vi.mock('../config/settings', () => ({
  SettingScope: {
    User: 'user',
    Project: 'project',
  },
  getLoadableSettingScopes: () => ['user', 'project'],
}));

vi.mock('./settingsUtils', () => ({
  isInSettingsScope: vi.fn(),
}));

describe('dialogScopeUtils', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe('getScopeItems', () => {
    it('should return scope items with correct labels and values', () => {
      const items = getScopeItems();
      expect(items).toEqual([
        { label: 'User Settings', value: SettingScope.User },
        { label: 'Project Settings', value: SettingScope.Project },
      ]);
    });
  });

  describe('getScopeMessageForSetting', () => {
    let mockSettings: { forScope: ReturnType<typeof vi.fn> };

    beforeEach(() => {
      mockSettings = {
        forScope: vi.fn().mockReturnValue({ settings: {} }),
      };
    });

    it('should return empty string if not modified in other scopes', () => {
      // 【補足】他スコープで変更されていなければ注記は空文字（何も表示しない）。
      vi.mocked(isInSettingsScope).mockReturnValue(false);
      const message = getScopeMessageForSetting(
        'key',
        SettingScope.User,
        mockSettings as unknown as LoadedSettings,
      );
      expect(message).toBe('');
    });

    it('should return message indicating modification in other scopes', () => {
      // 【補足】isInSettingsScope が常に true＝現スコープ（User）にも他スコープ（Project）にも値がある
      // ので、"Also modified in Project" 形式の注記になる。
      vi.mocked(isInSettingsScope).mockReturnValue(true);

      const message = getScopeMessageForSetting(
        'key',
        SettingScope.User,
        mockSettings as unknown as LoadedSettings,
      );
      expect(message).toMatch(/Also modified in/);
      expect(message).toMatch(/Project/);
    });

    it('should return message indicating modification in other scopes but not current', () => {
      // 【補足】Project にだけ値があり、選択中の User には値がない場合は "Also" が付かず
      // "(Modified in Project)" になる。forScope と isInSettingsScope の両方を、スコープごとに
      // 別オブジェクトを返す/判定するよう実装して状況を作っている。
      const projectSettings = { scope: 'workspace' };
      const userSettings = { scope: 'user' };

      mockSettings.forScope.mockImplementation((scope: string) => {
        if (scope === SettingScope.Project)
          return { settings: projectSettings };
        if (scope === SettingScope.User) return { settings: userSettings };
        return { settings: {} };
      });

      vi.mocked(isInSettingsScope).mockImplementation(
        (_key, settings: unknown) => {
          if (settings === projectSettings) return true;
          if (settings === userSettings) return false;
          return false;
        },
      );

      const message = getScopeMessageForSetting(
        'key',
        SettingScope.User,
        mockSettings as unknown as LoadedSettings,
      );
      expect(message).toBe('(Modified in Project)');
    });
  });
});
