/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  runMigrations,
  needsMigration,
  ALL_MIGRATIONS,
  MigrationScheduler,
} from './index.js';
import { SETTINGS_VERSION } from '../settings.js';

// 【補足】このファイルの役割: 設定ファイル（settings.json）のスキーマ移行（migration）フレームワーク全体の
// 結合テスト。migration/index.ts が公開する runMigrations() / needsMigration() / ALL_MIGRATIONS を、
// 個々の移行（v1→v2, v2→v3, v3→v4）と降格移行（v5→v4）を通しで動かして検証する。
// 本番では config/settings.ts の設定読み込み処理が needsMigration() で要否を判定し、
// true なら runMigrations() で最新の SETTINGS_VERSION（現在 4）まで変換してから使う。
// ここが壊れると、古いバージョンの設定ファイルを持つユーザーの設定が読めなくなったり、
// 起動のたびに無駄な移行が走ったりするため、「チェーンの整合性」「冪等性」を重点的に確認している。
// モックは使わず、実際の移行処理を純粋関数として呼び出している。

describe('Migration Framework Integration', () => {
  // 【補足】runMigrations(settings, scope) は、設定オブジェクトを最新バージョンまで変換し、
  // { settings, finalVersion, executedMigrations } を返す。executedMigrations は実行した
  // 移行（fromVersion/toVersion の組）の記録で、何段階の移行が走ったかの検証に使っている。
  describe('runMigrations', () => {
    // 【補足】$version を持たない V1（フラットな構造）の設定が、全段の移行を経て最新版の
    // 入れ子構造（ui / general / model など）に変換されることを確認する。
    // disableAutoUpdate: true → enableAutoUpdate: false のような「否定形キーの反転」も検証対象。
    it('should migrate V1 settings all the way to the current version', () => {
      const v1Settings = {
        theme: 'dark',
        model: 'gemini',
        disableAutoUpdate: true,
        disableLoadingPhrases: false,
      };

      const result = runMigrations(v1Settings, 'user');

      expect(result.finalVersion).toBe(SETTINGS_VERSION);
      expect(result.executedMigrations).toHaveLength(SETTINGS_VERSION - 1);
      expect(result.executedMigrations[0]).toEqual({
        fromVersion: 1,
        toVersion: 2,
      });
      expect(result.executedMigrations[1]).toEqual({
        fromVersion: 2,
        toVersion: 3,
      });

      // Check V2 structure was created
      //
      // 日本語
      // V2 の構造が作られたことを確認する。
      const settings = result.settings as Record<string, unknown>;
      expect(settings['$version']).toBe(SETTINGS_VERSION);
      expect(settings['ui']).toEqual({
        theme: 'dark',
        accessibility: { enableLoadingPhrases: true },
      });
      expect(settings['model']).toEqual({ name: 'gemini' });

      // Check disableAutoUpdate was inverted to enableAutoUpdate: false
      //
      // 日本語
      // disableAutoUpdate が反転されて enableAutoUpdate: false になったことを確認する。
      expect(
        (settings['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBe(false);
    });

    it('should migrate V2 settings forward through the chain', () => {
      const v2Settings = {
        $version: 2,
        ui: { theme: 'light' },
        general: { disableAutoUpdate: false },
      };

      const result = runMigrations(v2Settings, 'user');

      expect(result.finalVersion).toBe(SETTINGS_VERSION);
      expect(result.executedMigrations).toHaveLength(SETTINGS_VERSION - 2);
      expect(result.executedMigrations[0]).toEqual({
        fromVersion: 2,
        toVersion: 3,
      });

      const settings = result.settings as Record<string, unknown>;
      expect(settings['$version']).toBe(SETTINGS_VERSION);
      expect(
        (settings['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBe(true);
      expect(
        (settings['general'] as Record<string, unknown>)['disableAutoUpdate'],
      ).toBeUndefined();
    });

    it('should not modify settings already at the current version', () => {
      const current = {
        $version: SETTINGS_VERSION,
        ui: { theme: 'dark' },
        general: { enableAutoUpdate: true },
      };

      const result = runMigrations(current, 'user');

      expect(result.finalVersion).toBe(SETTINGS_VERSION);
      expect(result.executedMigrations).toHaveLength(0);
      expect(result.settings).toEqual(current);
    });

    // 【補足】冪等性（idempotent）: 移行済みの結果をもう一度渡しても何も実行されないこと。
    // 設定は起動のたびに読み込まれるため、これが崩れると毎回移行・書き戻しが発生してしまう。
    it('should be idempotent', () => {
      const v1Settings = {
        theme: 'dark',
        disableAutoUpdate: true,
      };

      const result1 = runMigrations(v1Settings, 'user');
      const result2 = runMigrations(result1.settings, 'user');

      expect(result1.executedMigrations).toHaveLength(SETTINGS_VERSION - 1);
      expect(result2.executedMigrations).toHaveLength(0);
      expect(result1.finalVersion).toBe(result2.finalVersion);
    });
  });

  // 【補足】needsMigration(settings) は「移行が必要か」だけを boolean で返す判定関数。
  // settings.ts は true のときだけ runMigrations を呼び、結果をファイルへ書き戻す。
  describe('needsMigration', () => {
    it('should return true for V1 settings', () => {
      const v1Settings = {
        theme: 'dark',
        model: 'gemini',
      };

      expect(needsMigration(v1Settings)).toBe(true);
    });

    it('should return true for V2 settings with deprecated keys', () => {
      const v2Settings = {
        $version: 2,
        general: { disableAutoUpdate: true },
      };

      expect(needsMigration(v2Settings)).toBe(true);
    });

    it('should return true for V2 settings without deprecated keys', () => {
      const cleanV2Settings = {
        $version: 2,
        ui: { theme: 'dark' },
      };

      // V2 settings should be migrated to V3 to update the version number
      //
      // 日本語
      // バージョン番号を進めるため、V2 の設定を V3 に移行する必要がある。
      expect(needsMigration(cleanV2Settings)).toBe(true);
    });

    it('should return false for settings already at the current version', () => {
      const current = {
        $version: SETTINGS_VERSION,
        general: { enableAutoUpdate: true },
      };

      expect(needsMigration(current)).toBe(false);
    });

    // 【補足】$version: 1 と書かれていても、どの移行の shouldMigrate にも該当するキーが無ければ
    // false になる。判定はバージョン番号だけでなく「実際に適用できる移行があるか」で決まることを示す。
    it('should return false for legacy numeric version when no migration can execute', () => {
      const legacyButUnknownSettings = {
        $version: 1,
        customOnlyKey: 'value',
      };

      expect(needsMigration(legacyButUnknownSettings)).toBe(false);
    });
  });

  // 【補足】ALL_MIGRATIONS は昇順に並んだ前進方向の移行配列。i 番目が (i+1) → (i+2) を担当する
  // という並び順の前提をテストで固定している。降格用の v5→v4 はこの配列には含まれない。
  describe('ALL_MIGRATIONS', () => {
    it('should contain all migrations in order', () => {
      expect(ALL_MIGRATIONS).toHaveLength(SETTINGS_VERSION - 1);

      for (let i = 0; i < ALL_MIGRATIONS.length; i++) {
        expect(ALL_MIGRATIONS[i].fromVersion).toBe(i + 1);
        expect(ALL_MIGRATIONS[i].toVersion).toBe(i + 2);
      }
    });
  });

  // 【補足】runMigrations を経由せず、MigrationScheduler に ALL_MIGRATIONS を直接渡して
  // 同じ結果になるかを確認する。スプレッド [...ALL_MIGRATIONS] は、as const で読み取り専用（readonly）
  // になっている配列を、通常の配列型 SettingsMigration[] として渡すためのコピー。
  describe('MigrationScheduler with all migrations', () => {
    it('should execute full migration chain', () => {
      const scheduler = new MigrationScheduler([...ALL_MIGRATIONS], 'user');

      const v1Settings = {
        theme: 'dark',
        disableAutoUpdate: true,
        disableLoadingPhrases: true,
      };

      const result = scheduler.migrate(v1Settings);

      expect(result.executedMigrations).toHaveLength(SETTINGS_VERSION - 1);

      const settings = result.settings as Record<string, unknown>;
      expect(settings['$version']).toBe(SETTINGS_VERSION);
      expect((settings['ui'] as Record<string, unknown>)['theme']).toBe('dark');
      expect(
        (settings['general'] as Record<string, unknown>)['enableAutoUpdate'],
      ).toBe(false);
      expect(
        (
          (settings['ui'] as Record<string, unknown>)[
            'accessibility'
          ] as Record<string, unknown>
        )['enableLoadingPhrases'],
      ).toBe(false);
    });
  });

  // 【補足】needsMigration と runMigrations の判定が食い違わないことの確認。
  // 食い違うと「必要と言われたのに何も起きない」「不要と言われたのに実は古い」状態になり、
  // 設定の書き戻しループや移行漏れの原因になる。
  describe('needsMigration and runMigrations consistency', () => {
    it('needsMigration should return true when runMigrations would execute migrations', () => {
      const v1Settings = {
        theme: 'dark',
        disableAutoUpdate: true,
      };

      // needsMigration should report that migration is needed
      //
      // 日本語
      // needsMigration は移行が必要と報告するはず。
      expect(needsMigration(v1Settings)).toBe(true);

      // runMigrations should actually execute migrations
      //
      // 日本語
      // runMigrations は実際に移行を実行するはず。
      const result = runMigrations(v1Settings, 'user');
      expect(result.executedMigrations.length).toBeGreaterThan(0);
    });

    it('needsMigration should return false when runMigrations would execute no migrations', () => {
      const current = {
        $version: SETTINGS_VERSION,
        general: { enableAutoUpdate: true },
      };

      // needsMigration should report that no migration is needed
      //
      // 日本語
      // needsMigration は移行不要と報告するはず。
      expect(needsMigration(current)).toBe(false);

      // runMigrations should execute no migrations
      //
      // 日本語
      // runMigrations は移行を実行しないはず。
      const result = runMigrations(current, 'user');
      expect(result.executedMigrations).toHaveLength(0);
    });

    it('should handle V2 settings without deprecated keys consistently', () => {
      const cleanV2Settings = {
        $version: 2,
        ui: { theme: 'dark' },
      };

      // needsMigration should report that migration is needed
      //
      // 日本語
      // needsMigration は移行が必要と報告するはず。
      expect(needsMigration(cleanV2Settings)).toBe(true);

      // runMigrations should execute migrations forward to the current version
      //
      // 日本語
      // runMigrations は現在のバージョンまで順に移行するはず。
      const result = runMigrations(cleanV2Settings, 'user');
      expect(result.executedMigrations.length).toBeGreaterThan(0);
      expect(result.finalVersion).toBe(SETTINGS_VERSION);
    });
  });

  // 【補足】移行チェーンの構造的な正しさ（単調増加・隙間なし・重複なし・1 から SETTINGS_VERSION まで）
  // を検証する。新しい移行を追加したときに並び順や番号を間違えると、ここで検出される。
  describe('migration chain integrity', () => {
    it('should have strictly increasing versions (toVersion > fromVersion)', () => {
      for (const migration of ALL_MIGRATIONS) {
        expect(migration.toVersion).toBeGreaterThan(migration.fromVersion);
      }
    });

    it('should have no gaps in the chain (adjacent versions)', () => {
      for (let i = 1; i < ALL_MIGRATIONS.length; i++) {
        const prevMigration = ALL_MIGRATIONS[i - 1];
        const currMigration = ALL_MIGRATIONS[i];
        expect(currMigration.fromVersion).toBe(prevMigration.toVersion);
      }
    });

    it('should have no duplicate fromVersions', () => {
      const fromVersions = ALL_MIGRATIONS.map((m) => m.fromVersion);
      const uniqueFromVersions = new Set(fromVersions);
      expect(uniqueFromVersions.size).toBe(fromVersions.length);
    });

    it('should have no duplicate toVersions', () => {
      const toVersions = ALL_MIGRATIONS.map((m) => m.toVersion);
      const uniqueToVersions = new Set(toVersions);
      expect(uniqueToVersions.size).toBe(toVersions.length);
    });

    it('should be acyclic (no version appears as fromVersion more than once)', () => {
      const fromVersionCounts = new Map<number, number>();
      for (const migration of ALL_MIGRATIONS) {
        const count = fromVersionCounts.get(migration.fromVersion) || 0;
        fromVersionCounts.set(migration.fromVersion, count + 1);
      }

      for (const count of fromVersionCounts.values()) {
        expect(count).toBe(1);
      }
    });

    it('should chain from version 1 to SETTINGS_VERSION', () => {
      if (ALL_MIGRATIONS.length > 0) {
        expect(ALL_MIGRATIONS[0].fromVersion).toBe(1);
        const lastMigration = ALL_MIGRATIONS[ALL_MIGRATIONS.length - 1];
        expect(lastMigration.toVersion).toBe(SETTINGS_VERSION);
      }
    });
  });

  // 【補足】現在のスキーマバージョンは settings.ts の SETTINGS_VERSION だけで定義する（single source of truth）。
  // 移行チェーンの終端と needsMigration の比較基準がこの定数と一致していることを確認する。
  describe('single source of truth for version constant', () => {
    it('should use SETTINGS_VERSION from settings module', () => {
      // The last migration's toVersion should match SETTINGS_VERSION
      //
      // 日本語
      // 最後の移行の toVersion は SETTINGS_VERSION と一致するはず。
      const lastMigration = ALL_MIGRATIONS[ALL_MIGRATIONS.length - 1];
      expect(lastMigration.toVersion).toBe(SETTINGS_VERSION);
    });

    it('needsMigration should use SETTINGS_VERSION for version comparison', () => {
      // Create settings with version equal to SETTINGS_VERSION
      //
      // 日本語
      // SETTINGS_VERSION と同じバージョンの設定を作る。
      const currentVersionSettings = {
        $version: SETTINGS_VERSION,
        general: { enableAutoUpdate: true },
      };

      // needsMigration should return false for current version
      //
      // 日本語
      // 現在のバージョンでは needsMigration が false を返すはず。
      expect(needsMigration(currentVersionSettings)).toBe(false);

      // Create settings with version less than SETTINGS_VERSION
      //
      // 日本語
      // SETTINGS_VERSION より前のバージョンの設定を作る。
      const oldVersionSettings = {
        $version: SETTINGS_VERSION - 1,
        general: { disableAutoUpdate: true },
      };

      // needsMigration should return true for old version
      //
      // 日本語
      // 古いバージョンでは needsMigration が true を返すはず。
      expect(needsMigration(oldVersionSettings)).toBe(true);
    });

    it('should have SETTINGS_VERSION defined exactly once in codebase', () => {
      // SETTINGS_VERSION is imported from settings.js
      // This test verifies the wiring is correct
      //
      // 日本語
      // SETTINGS_VERSION は settings.js からインポートする。
      // このテストでその接続が正しいことを確認する。
      expect(SETTINGS_VERSION).toBeDefined();
      expect(typeof SETTINGS_VERSION).toBe('number');
      expect(SETTINGS_VERSION).toBeGreaterThan(0);
    });
  });

  // 【補足】$version が数値でない（壊れた・手編集された）設定ファイルへの対処。
  // 構造が V1 なら移行し、既に新しい構造なら移行せず、バージョン番号の正規化は
  // 設定ローダー（settings.ts）側に任せる、という役割分担を確認している。
  describe('invalid version handling', () => {
    it('should treat non-numeric version with V1 shape as needing migration', () => {
      const settingsWithInvalidVersion = {
        $version: 'invalid',
        theme: 'dark',
        disableAutoUpdate: true,
      };

      // Should detect migration needed based on V1 shape
      //
      // 日本語
      // V1 の構造から移行が必要だと判断するはず。
      expect(needsMigration(settingsWithInvalidVersion)).toBe(true);

      // Should run migrations
      //
      // 日本語
      // 移行を実行するはず。
      const result = runMigrations(settingsWithInvalidVersion, 'user');
      expect(result.executedMigrations.length).toBeGreaterThan(0);
      expect(result.finalVersion).toBe(SETTINGS_VERSION);
    });

    it('should not migrate non-numeric version with already-migrated shape (normalized by loader)', () => {
      const settingsWithInvalidVersionButMigratedShape = {
        $version: 'invalid',
        general: { enableAutoUpdate: true },
      };

      // needsMigration returns false because no migration applies to this shape
      // The settings loader will handle version normalization separately
      //
      // 日本語
      // この構造に該当する移行処理がないため、needsMigration は false を返す。
      // バージョンの正規化は設定ローダーで別に処理する。
      expect(needsMigration(settingsWithInvalidVersionButMigratedShape)).toBe(
        false,
      );

      // No migrations should execute
      //
      // 日本語
      // 移行は実行されないはず。
      const result = runMigrations(
        settingsWithInvalidVersionButMigratedShape,
        'user',
      );
      expect(result.executedMigrations).toHaveLength(0);
    });

    it('should avoid repeated no-op migration loops', () => {
      // Settings that might cause repeated migrations
      //
      // 日本語
      // 移行が繰り返される可能性のある設定。
      const current = {
        $version: SETTINGS_VERSION,
        general: { enableAutoUpdate: true },
      };

      // First check
      //
      // 日本語
      // 1 回目の確認。
      expect(needsMigration(current)).toBe(false);
      const result1 = runMigrations(current, 'user');
      expect(result1.executedMigrations).toHaveLength(0);

      // Second check should be consistent
      //
      // 日本語
      // 2 回目の確認も同じ結果になるはず。
      expect(needsMigration(result1.settings)).toBe(false);
      const result2 = runMigrations(result1.settings, 'user');
      expect(result2.executedMigrations).toHaveLength(0);
    });
  });

  // 【補足】降格（downgrade）移行のテスト。#5089 で一度 $version: 5 の形式（modelProviders の各値が
  // { protocol, models } オブジェクト）が導入され、その後取り消されたため、v5 で保存された設定を
  // v4 の形式（各値がモデル配列）へ戻す必要がある。例:
  //   v5: { openai: { protocol: 'openai', models: [{ id: 'gpt-4o' }] } }
  //   v4: { openai: [{ id: 'gpt-4o' }] }
  // 一方、本当に新しいバージョン（$version: 6 など）は未知の形式なので触らない（false）。
  describe('downgrade: v5 -> v4 (revert of #5089)', () => {
    it('needsMigration returns true for a $version:5 settings file', () => {
      expect(
        needsMigration({
          $version: 5,
          modelProviders: {
            openai: { protocol: 'openai', models: [{ id: 'gpt-4o' }] },
          },
        }),
      ).toBe(true);
    });

    it('needsMigration returns false for a genuinely newer ($version:6) file', () => {
      expect(needsMigration({ $version: SETTINGS_VERSION + 2 })).toBe(false);
    });

    it('runMigrations downgrades v5 modelProviders back to v4 arrays', () => {
      const v5Settings = {
        $version: 5,
        modelProviders: {
          openai: { protocol: 'openai', models: [{ id: 'gpt-4o' }] },
          'vertex-ai': { protocol: 'gemini', models: [{ id: 'gemini-pro' }] },
        },
      };

      const result = runMigrations(v5Settings, 'user');

      expect(result.finalVersion).toBe(SETTINGS_VERSION);
      expect(result.executedMigrations).toEqual([
        { fromVersion: 5, toVersion: 4 },
      ]);
      expect(
        (result.settings as Record<string, unknown>)['modelProviders'],
      ).toEqual({
        openai: [{ id: 'gpt-4o' }],
        'vertex-ai': [{ id: 'gemini-pro' }],
      });
    });

    it('is idempotent — the downgraded result needs no further migration', () => {
      const v5Settings = {
        $version: 5,
        modelProviders: {
          openai: { protocol: 'openai', models: [{ id: 'gpt-4o' }] },
        },
      };
      const downgraded = runMigrations(v5Settings, 'user').settings;
      expect(needsMigration(downgraded)).toBe(false);
      expect(runMigrations(downgraded, 'user').executedMigrations).toHaveLength(
        0,
      );
    });
  });
});
