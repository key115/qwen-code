/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { V2ToV3Migration } from './v2-to-v3.js';

// 【補足】このファイルの役割: V2 → V3 の設定移行（v2-to-v3.ts の V2ToV3Migration）の単体テスト。
// V3 では否定形の disable* キーを肯定形の enable* キーに置き換え、値を反転する。例:
//   general.disableAutoUpdate: true  →  general.enableAutoUpdate: false
// disableAutoUpdate と disableUpdateNag は 1 つの enableAutoUpdate に統合（consolidate）され、
// どちらかが true なら enableAutoUpdate は false になる。
// 手編集で壊れた値（'true' 文字列、数値、null、配列など）への対処と、その際の warnings
// （settings.ts が移行後にユーザーへ表示する警告メッセージ）の有無も詳しく検証している。

describe('V2ToV3Migration', () => {
  const migration = new V2ToV3Migration();

  // 【補足】$version: 2 なら（disable* キーの有無にかかわらず）常に true。
  // $version の無い V1 形式は v1→v2 の担当なので false になる。
  describe('shouldMigrate', () => {
    it('should return true for V2 settings with deprecated disable* keys', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: true },
      };

      expect(migration.shouldMigrate(v2Settings)).toBe(true);
    });

    it('should return true for V2 settings with ui.accessibility.disableLoadingPhrases', () => {
      const v2Settings = {
        $version: 2,
        ui: { accessibility: { disableLoadingPhrases: false } },
      };

      expect(migration.shouldMigrate(v2Settings)).toBe(true);
    });

    it('should return false for V3 settings', () => {
      const v3Settings = {
        $version: 3,
        general: { enableAutoUpdate: true },
      };

      expect(migration.shouldMigrate(v3Settings)).toBe(false);
    });

    it('should return false for V1 settings without version', () => {
      const v1Settings = {
        theme: 'dark',
        disableAutoUpdate: true,
      };

      expect(migration.shouldMigrate(v1Settings)).toBe(false);
    });

    it('should return true for V2 settings without deprecated keys', () => {
      const cleanV2Settings = {
        $version: 2,
        ui: { theme: 'dark' },
        general: { enableAutoUpdate: true },
      };

      // V2 settings should always be migrated to V3 to update the version number
      //
      // 日本語
      // V2 の設定はバージョン番号の更新のため、必ず V3 に移行する。
      expect(migration.shouldMigrate(cleanV2Settings)).toBe(true);
    });

    it('should return false for null input', () => {
      expect(migration.shouldMigrate(null)).toBe(false);
    });

    it('should return false for non-object input', () => {
      expect(migration.shouldMigrate('string')).toBe(false);
      expect(migration.shouldMigrate(123)).toBe(false);
    });
  });

  // 【補足】以下は大きく 3 種類: (1) 正しい boolean の反転、(2) 'true' / 'FALSE' などの文字列を
  // 大文字小文字を無視して boolean に変換（coerce）する救済、(3) 解釈できない値はキーごと削除し
  // warnings に該当パス（例: 'general.disableAutoUpdate'）を含むメッセージを 1 件追加する。
  describe('migrate', () => {
    it('should migrate disableAutoUpdate to enableAutoUpdate with inverted value', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: true },
      };

      const { settings: result } = migration.migrate(v2Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBe(false);
      expect(
        (result['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
    });

    it('should migrate disableLoadingPhrases to enableLoadingPhrases', () => {
      const v2Settings = {
        $version: 2,
        ui: { accessibility: { disableLoadingPhrases: true } },
      };

      const { settings: result } = migration.migrate(v2Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['ui'] as Record<string, unknown>)['accessibility'],
      ).toEqual({
        enableLoadingPhrases: false,
      });
    });

    it('should migrate disableFuzzySearch to enableFuzzySearch', () => {
      const v2Settings = {
        $version: 2,
        context: { fileFiltering: { disableFuzzySearch: false } },
      };

      const { settings: result } = migration.migrate(v2Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['context'] as Record<string, unknown>)['fileFiltering'],
      ).toEqual({
        enableFuzzySearch: true,
      });
    });

    it('should migrate disableCacheControl to enableCacheControl', () => {
      const v2Settings = {
        $version: 2,
        model: { generationConfig: { disableCacheControl: true } },
      };

      const { settings: result } = migration.migrate(v2Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['model'] as Record<string, unknown>)['generationConfig'],
      ).toEqual({
        enableCacheControl: false,
      });
    });

    it('should handle consolidated disableAutoUpdate and disableUpdateNag', () => {
      const v2Settings = {
        $version: 2,
        general: {
          disableAutoUpdate: true,
          disableUpdateNag: false,
        },
      };

      const { settings: result } = migration.migrate(v2Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(3);
      // If ANY disable* is true, enable should be false
      //
      // 日本語
      // disable* が 1 つでも true なら、対応する enable* は false になるはず。
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBe(false);
      expect(
        (result['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
      expect(
        (result['general'] as Record<string, unknown>)['disableUpdateNag'],
      ).toBeUndefined();
    });

    it('should set enableAutoUpdate to true when both disable* are false', () => {
      const v2Settings = {
        $version: 2,
        general: {
          disableAutoUpdate: false,
          disableUpdateNag: false,
        },
      };

      const { settings: result } = migration.migrate(v2Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBe(true);
    });

    it('should preserve other settings during migration', () => {
      const v2Settings = {
        $version: 2,
        ui: {
          theme: 'dark',
          accessibility: { disableLoadingPhrases: true },
        },
        model: {
          name: 'gemini',
        },
      };

      const { settings: result } = migration.migrate(v2Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(3);
      expect((result['ui'] as Record<string, unknown>)['theme']).toBe('dark');
      expect((result['model'] as Record<string, unknown>)['name']).toBe(
        'gemini',
      );
      expect(
        (result['ui'] as Record<string, unknown>)['accessibility'],
      ).toEqual({
        enableLoadingPhrases: false,
      });
    });

    it('should not modify the input object', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: true },
      };

      const result = migration.migrate(v2Settings, 'user');

      expect(v2Settings.general).toEqual({ disableAutoUpdate: true });
      expect(result).not.toBe(v2Settings);
    });

    it('should throw error for non-object input', () => {
      expect(() => migration.migrate(null, 'user')).toThrow(
        'Settings must be an object',
      );
      expect(() => migration.migrate('string', 'user')).toThrow(
        'Settings must be an object',
      );
    });

    it('should handle multiple deprecated keys in one migration', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: false },
        ui: { accessibility: { disableLoadingPhrases: false } },
        context: { fileFiltering: { disableFuzzySearch: false } },
      };

      const { settings: result } = migration.migrate(v2Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBe(true);
      expect(
        (result['ui'] as Record<string, unknown>)['accessibility'],
      ).toEqual({
        enableLoadingPhrases: true,
      });
      expect(
        (result['context'] as Record<string, unknown>)['fileFiltering'],
      ).toEqual({
        enableFuzzySearch: true,
      });
    });

    // 【補足】文字列 "true" / "false" は意図が明確なので警告なしで boolean として扱う（warnings は 0 件）。
    it('should coerce string "true" and remove deprecated key', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: 'true' },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBe(false);
      expect(warnings).toHaveLength(0);
    });

    it('should coerce string "false" and remove deprecated key', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: 'false' },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBe(true);
      expect(warnings).toHaveLength(0);
    });

    it('should coerce case-insensitive strings for consolidated keys', () => {
      const v2Settings = {
        $version: 2,
        general: {
          disableAutoUpdate: 'TRUE',
          disableUpdateNag: 'FALSE',
        },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
      expect(
        (result['general'] as Record<string, unknown>)['disableUpdateNag'],
      ).toBeUndefined();
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBe(false);
      expect(warnings).toHaveLength(0);
    });

    // 【補足】数値など解釈できない値は、enable* を推測で作らずに削除し、警告で知らせる。
    // 推測で値を作ると、ユーザーの意図と逆の設定（自動更新の有効/無効など）になる恐れがあるため。
    it('should remove number value and emit warning', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: 123 },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('general.disableAutoUpdate');
    });

    it('should remove invalid string value and emit warning', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: 'invalid-string' },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('general.disableAutoUpdate');
    });

    it('should coerce disableCacheControl string "true"', () => {
      const v2Settings = {
        $version: 2,
        model: { generationConfig: { disableCacheControl: 'true' } },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['model'] as Record<string, unknown>)['generationConfig'],
      ).toEqual({
        enableCacheControl: false,
      });
      expect(warnings).toHaveLength(0);
    });

    it('should coerce disableCacheControl string "false"', () => {
      const v2Settings = {
        $version: 2,
        model: { generationConfig: { disableCacheControl: 'false' } },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['model'] as Record<string, unknown>)['generationConfig'],
      ).toEqual({
        enableCacheControl: true,
      });
      expect(warnings).toHaveLength(0);
    });

    it('should remove disableCacheControl number value and emit warning', () => {
      const v2Settings = {
        $version: 2,
        model: { generationConfig: { disableCacheControl: 456 } },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['model'] as Record<string, unknown>)['generationConfig'],
      ).toEqual({});
      expect(
        (
          (result['model'] as Record<string, unknown>)[
            'generationConfig'
          ] as Record<string, unknown>
        )['enableCacheControl'],
      ).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(
        'model.generationConfig.disableCacheControl',
      );
    });

    it('should handle mixed valid and invalid disableAutoUpdate and disableUpdateNag', () => {
      const v2Settings = {
        $version: 2,
        general: {
          disableAutoUpdate: true,
          disableUpdateNag: 'invalid',
        },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      // Only valid values should contribute to the consolidated result
      // Since disableAutoUpdate is true, enableAutoUpdate should be false
      //
      // 日本語
      // 有効な値だけを統合結果の計算に使う。
      // disableAutoUpdate が true なので、enableAutoUpdate は false になるはず。
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBe(false);
      expect(
        (result['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
      expect(
        (result['general'] as Record<string, unknown>)['disableUpdateNag'],
      ).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('general.disableUpdateNag');
    });

    it('should remove object value for disable key and emit warning', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: { nested: 'value' } },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('general.disableAutoUpdate');
    });

    it('should remove array value for disable key and emit warning', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: [1, 2, 3] },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('general.disableAutoUpdate');
    });

    it('should remove null value for disable key and emit warning', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: null },
      };

      const { settings: result, warnings } = migration.migrate(
        v2Settings,
        'user',
      ) as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(result['$version']).toBe(3);
      expect(
        (result['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
      expect(
        (result['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('general.disableAutoUpdate');
    });
  });

  describe('version properties', () => {
    it('should have correct fromVersion', () => {
      expect(migration.fromVersion).toBe(2);
    });

    it('should have correct toVersion', () => {
      expect(migration.toVersion).toBe(3);
    });
  });
});
