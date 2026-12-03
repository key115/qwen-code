/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { V1ToV2Migration } from './v1-to-v2.js';

// 【補足】このファイルの役割: V1 → V2 の設定移行（v1-to-v2.ts の V1ToV2Migration）の単体テスト。
// V1 はトップレベルに theme / model / disableAutoUpdate などが平坦に並ぶ古い形式、
// V2 は ui / model / general / tools などに分類した入れ子形式で、$version: 2 が付く。例:
//   V1: { theme: 'dark', model: 'gemini' }
//   V2: { $version: 2, ui: { theme: 'dark' }, model: { name: 'gemini' } }
// この段階では disable* の意味の反転（disable → enable）はせず、構造だけを変える（反転は v2→v3 の役割）。
// 「ユーザーの設定値を失わない」ことが最重要なので、未知キーや衝突時の値の保持も検証している。

describe('V1ToV2Migration', () => {
  const migration = new V1ToV2Migration();

  // 【補足】shouldMigrate は「この設定は V1 形式か」を判定する。$version があれば V2 以降とみなし false、
  // 無ければ V1 の目印キー（V1_INDICATOR_KEYS）がトップレベルにあるかで判断する。
  // null や文字列など、オブジェクトでない入力では例外を投げずに false を返すことも確認する。
  describe('shouldMigrate', () => {
    it('should return true for V1 settings without version and with V1 keys', () => {
      const v1Settings = {
        theme: 'dark',
        model: 'gemini',
      };

      expect(migration.shouldMigrate(v1Settings)).toBe(true);
    });

    it('should return true for V1 settings with disable* keys', () => {
      const v1Settings = {
        disableAutoUpdate: true,
        disableLoadingPhrases: false,
      };

      expect(migration.shouldMigrate(v1Settings)).toBe(true);
    });

    it('should return false for settings with $version field', () => {
      const v2Settings = {
        $version: 2,
        ui: { theme: 'dark' },
      };

      expect(migration.shouldMigrate(v2Settings)).toBe(false);
    });

    it('should return false for V3 settings', () => {
      const v3Settings = {
        $version: 3,
        general: { enableAutoUpdate: true },
      };

      expect(migration.shouldMigrate(v3Settings)).toBe(false);
    });

    it('should return false for settings without V1 indicator keys', () => {
      const unknownSettings = {
        customKey: 'value',
        anotherKey: 123,
      };

      expect(migration.shouldMigrate(unknownSettings)).toBe(false);
    });

    it('should return false for null input', () => {
      expect(migration.shouldMigrate(null)).toBe(false);
    });

    it('should return false for non-object input', () => {
      expect(migration.shouldMigrate('string')).toBe(false);
      expect(migration.shouldMigrate(123)).toBe(false);
    });
  });

  // 【補足】migrate(settings, scope) の変換結果を検証する。戻り値は { settings, warnings } なので、
  // `as { settings: Record<string, unknown>; ... }` で型を絞って（型アサーション。Java のキャストに近いが実行時チェックはない）
  // 分割代入 `{ settings: result }` で settings を result という名前で取り出している。
  describe('migrate', () => {
    it('should migrate flat V1 keys to nested V2 structure', () => {
      const v1Settings = {
        theme: 'dark',
        model: 'gemini',
        autoAccept: true,
        hideTips: false,
      };

      const { settings: result } = migration.migrate(v1Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(2);
      expect(result['ui']).toEqual({ theme: 'dark', hideTips: false });
      expect(result['model']).toEqual({ name: 'gemini' });
      expect(result['tools']).toEqual({ autoAccept: true });
    });

    it('should migrate disable* keys to nested V2 paths without inversion', () => {
      const v1Settings = {
        theme: 'light',
        disableAutoUpdate: true,
        disableLoadingPhrases: false,
      };

      const { settings: result } = migration.migrate(v1Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(2);
      expect(result['general']).toEqual({ disableAutoUpdate: true });
      expect(result['ui']).toEqual({
        theme: 'light',
        accessibility: { disableLoadingPhrases: false },
      });
    });

    // 【補足】「統合対象（CONSOLIDATED_DISABLE_KEYS）」の disable* キーは、旧安定版の挙動に合わせて
    // リテラルの true だけを true とし、'false' という文字列や null などはすべて false に正規化する。
    it('should normalize consolidated disable* non-boolean values to false', () => {
      const v1Settings = {
        theme: 'dark',
        disableAutoUpdate: 'false',
        disableUpdateNag: null,
      };

      const { settings: result } = migration.migrate(v1Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(2);
      expect(result['general']).toEqual({
        disableAutoUpdate: false,
        disableUpdateNag: false,
      });
    });

    // 【補足】統合対象外の disable* キーは、明示的な boolean のときだけ移行する。'TRUE' や 1 のような
    // 不正な値は移行先に書かれず捨てられる（誤って有効/無効を切り替えないため）。
    it('should drop non-boolean non-consolidated disable* values', () => {
      const v1Settings = {
        theme: 'dark',
        disableLoadingPhrases: 'TRUE',
        disableFuzzySearch: 1,
      };

      const { settings: result } = migration.migrate(v1Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(2);
      expect(
        (result['ui'] as Record<string, unknown>)?.['accessibility'],
      ).toBeUndefined();
      expect(
        (
          (result['context'] as Record<string, unknown>)?.[
            'fileFiltering'
          ] as Record<string, unknown>
        )?.['disableFuzzySearch'],
      ).toBeUndefined();
    });

    it('should preserve mcpServers at top level', () => {
      const v1Settings = {
        theme: 'dark',
        mcpServers: {
          myServer: { command: 'node', args: ['server.js'] },
        },
      };

      const { settings: result } = migration.migrate(v1Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(2);
      expect(result['mcpServers']).toEqual({
        myServer: { command: 'node', args: ['server.js'] },
      });
    });

    it('should preserve unrecognized keys', () => {
      const v1Settings = {
        theme: 'dark',
        myCustomSetting: 'value',
        anotherCustom: 123,
      };

      const { settings: result } = migration.migrate(v1Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(2);
      expect(result['myCustomSetting']).toBe('value');
      expect(result['anotherCustom']).toBe(123);
    });

    // 【補足】衝突時の保護: V1 ファイルに ui や general が文字列として既に存在すると、その下に
    // theme などを書き込めない。この場合は既存の値を壊さず残し、入れ子への書き込みを諦める。
    it('should preserve non-object parent path values on collision', () => {
      const v1Settings = {
        theme: 'dark',
        disableAutoUpdate: true,
        ui: 'legacy-ui-string',
        general: 'legacy-general-string',
      };

      const { settings: result } = migration.migrate(v1Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(2);
      expect(result['ui']).toBe('legacy-ui-string');
      expect(result['general']).toBe('legacy-general-string');
    });

    // 【補足】移行は純粋関数であるべきなので、入力オブジェクトを書き換えず新しいオブジェクトを返すこと。
    // toBe は参照の同一性（Java の ==）、toEqual は中身の比較（equals 相当）。
    it('should not modify the input object', () => {
      const v1Settings = {
        theme: 'dark',
        model: 'gemini',
      };

      const { settings: result } = migration.migrate(v1Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(v1Settings).toEqual({ theme: 'dark', model: 'gemini' });
      expect(result).not.toBe(v1Settings);
    });

    it('should throw error for non-object input', () => {
      expect(() => migration.migrate(null, 'user')).toThrow(
        'Settings must be an object',
      );
      expect(() => migration.migrate('string', 'user')).toThrow(
        'Settings must be an object',
      );
    });

    it('should handle empty V1 settings', () => {
      const v1Settings = {
        theme: 'dark',
      };

      const { settings: result } = migration.migrate(v1Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(2);
      expect(result['ui']).toEqual({ theme: 'dark' });
    });

    it('should correctly handle all V1 indicator keys', () => {
      const v1Settings = {
        theme: 'dark',
        model: 'gemini',
        autoAccept: true,
        hideTips: false,
        vimMode: true,
        checkpointing: false,
        telemetry: {},
        accessibility: {},
        extensions: [],
        mcpServers: {},
      };

      const { settings: result } = migration.migrate(v1Settings, 'user') as {
        settings: Record<string, unknown>;
        warnings: unknown[];
      };

      expect(result['$version']).toBe(2);
    });
  });

  describe('version properties', () => {
    it('should have correct fromVersion', () => {
      expect(migration.fromVersion).toBe(1);
    });

    it('should have correct toVersion', () => {
      expect(migration.toVersion).toBe(2);
    });
  });
});
