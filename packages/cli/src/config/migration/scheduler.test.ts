/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { MigrationScheduler } from './scheduler.js';

import type { SettingsMigration } from './types.js';

// 【補足】このファイルの役割: MigrationScheduler（scheduler.ts）の単体テスト。
// スケジューラーは登録順に各移行の shouldMigrate() を呼び、true のものだけ migrate() を実行して
// 結果を次の移行へ引き継ぐ「チェーン実行器」で、バージョン判定ロジック自体は持たない。
// ここでは実際の移行（versions/*.ts）ではなく vi.fn() で作ったモックの移行を使い、
// 「呼び出し順」「スキップ」「結果の受け渡し」「例外の伝播」といったスケジューラー固有の振る舞いだけを検証する。
// 本番では migration/index.ts の runMigrations() からこのクラスが使われる。

describe('MigrationScheduler', () => {
  // Mock migration for testing
  //
  // 日本語
  // テスト用の移行処理のモック。
  // 【補足】shouldMigrate は固定値を返す vi.fn()（呼び出し回数を後で検証できる Java の Mockito の mock に相当）。
  // migrate は入力をスプレッド（...）でコピーし $version だけ toVersion に書き換えた新オブジェクトを返す。
  const createMockMigration = (
    fromVersion: number,
    toVersion: number,
    shouldMigrateResult: boolean,
  ): SettingsMigration => ({
    fromVersion,
    toVersion,
    shouldMigrate: vi.fn().mockReturnValue(shouldMigrateResult),
    migrate: vi.fn((settings) => ({
      settings: {
        ...(settings as Record<string, unknown>),
        $version: toVersion,
      },
      warnings: [],
    })),
  });

  it('should execute migrations in order when shouldMigrate returns true', () => {
    const migration1 = createMockMigration(1, 2, true);
    const migration2 = createMockMigration(2, 3, true);

    const scheduler = new MigrationScheduler([migration1, migration2], 'user');
    const result = scheduler.migrate({ $version: 1, someKey: 'value' });

    expect(migration1.shouldMigrate).toHaveBeenCalledTimes(1);
    expect(migration1.migrate).toHaveBeenCalledTimes(1);
    expect(migration2.shouldMigrate).toHaveBeenCalledTimes(1);
    expect(migration2.migrate).toHaveBeenCalledTimes(1);

    expect(result.executedMigrations).toHaveLength(2);
    expect(result.executedMigrations[0]).toEqual({
      fromVersion: 1,
      toVersion: 2,
    });
    expect(result.executedMigrations[1]).toEqual({
      fromVersion: 2,
      toVersion: 3,
    });
    expect(result.finalVersion).toBe(3);
  });

  // 【補足】shouldMigrate が false の移行は migrate() が呼ばれず、executedMigrations にも記録されないこと。
  it('should skip migrations when shouldMigrate returns false', () => {
    const migration1 = createMockMigration(1, 2, false);
    const migration2 = createMockMigration(2, 3, true);

    const scheduler = new MigrationScheduler([migration1, migration2], 'user');
    const result = scheduler.migrate({ $version: 2, someKey: 'value' });

    expect(migration1.shouldMigrate).toHaveBeenCalledTimes(1);
    expect(migration1.migrate).not.toHaveBeenCalled();
    expect(migration2.shouldMigrate).toHaveBeenCalledTimes(1);
    expect(migration2.migrate).toHaveBeenCalledTimes(1);

    expect(result.executedMigrations).toHaveLength(1);
    expect(result.executedMigrations[0]).toEqual({
      fromVersion: 2,
      toVersion: 3,
    });
  });

  it('should be idempotent - running migrations twice produces same result', () => {
    // Create a migration that checks the version to determine if migration is needed
    //
    // 日本語
    // バージョンを確認して移行の必要性を決める処理を作る。
    const migration1: SettingsMigration = {
      fromVersion: 1,
      toVersion: 2,
      shouldMigrate: vi.fn((settings) => {
        const s = settings as Record<string, unknown>;
        return s['$version'] !== 2;
      }),
      migrate: vi.fn((settings) => ({
        settings: {
          ...(settings as Record<string, unknown>),
          $version: 2,
        },
        warnings: [],
      })),
    };

    const scheduler = new MigrationScheduler([migration1], 'user');
    const input = { theme: 'dark' };

    const result1 = scheduler.migrate(input);
    const result2 = scheduler.migrate(result1.settings);

    expect(result1.executedMigrations).toHaveLength(1);
    expect(result2.executedMigrations).toHaveLength(0);
    expect(result1.finalVersion).toBe(result2.finalVersion);
  });

  // 【補足】前の移行の出力（transformed: true を含む）が、次の移行の shouldMigrate の入力になることを確認する。
  // 元の入力が渡され続けるバグがあると、チェーンが正しく繋がらない。
  it('should pass updated settings to each migration', () => {
    const migration1: SettingsMigration = {
      fromVersion: 1,
      toVersion: 2,
      shouldMigrate: vi.fn().mockReturnValue(true),
      migrate: vi.fn(() => ({
        settings: { $version: 2, transformed: true },
        warnings: [],
      })),
    };

    const migration2: SettingsMigration = {
      fromVersion: 2,
      toVersion: 3,
      shouldMigrate: vi.fn().mockReturnValue(true),
      migrate: vi.fn((s) => ({ settings: s, warnings: [] })),
    };

    const scheduler = new MigrationScheduler([migration1, migration2], 'user');
    scheduler.migrate({ $version: 1 });

    expect(migration2.shouldMigrate).toHaveBeenCalledWith(
      expect.objectContaining({ $version: 2, transformed: true }),
    );
  });

  it('should handle empty migrations array', () => {
    const scheduler = new MigrationScheduler([], 'user');
    const result = scheduler.migrate({ $version: 1, key: 'value' });

    expect(result.executedMigrations).toHaveLength(0);
    expect(result.finalVersion).toBe(1);
    expect(result.settings).toEqual({ $version: 1, key: 'value' });
  });

  // 【補足】移行中の例外はスケジューラー内でログ出力された後、握りつぶされずに再スロー（rethrow）される。
  // 呼び出し側（settings.ts）がエラーとして扱えるようにするため。
  it('should throw error when migration fails', () => {
    const migration1: SettingsMigration = {
      fromVersion: 1,
      toVersion: 2,
      shouldMigrate: vi.fn().mockReturnValue(true),
      migrate: vi.fn().mockImplementation(() => {
        throw new Error('Migration failed');
      }),
    };

    const scheduler = new MigrationScheduler([migration1], 'user');

    expect(() => scheduler.migrate({ $version: 1 })).toThrow(
      'Migration failed',
    );
  });

  // 【補足】$version が無い設定（V1 相当）でも移行が走り、最終バージョンは移行後の $version（2）になること。
  // スケジューラーは $version が無いと 1 とみなす（?? 1）。
  it('should handle settings without version field', () => {
    const migration1 = createMockMigration(1, 2, true);

    const scheduler = new MigrationScheduler([migration1], 'user');
    const result = scheduler.migrate({ theme: 'dark' });

    expect(result.finalVersion).toBe(2);
    expect(result.executedMigrations).toHaveLength(1);
  });
});
