/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '@qwen-code/qwen-code-core';
import type { SettingsMigration, MigrationResult } from './types.js';

const debugLogger = createDebugLogger('SETTINGS_MIGRATION');

/**
 * Formats a SettingScope enum value to a human-readable string.
 * - Converts to lowercase
 * - Special case: 'SystemDefaults' -> 'system default'
 *
 * 日本語
 * SettingScope の列挙値を分かりやすい文字列に整形する。
 * - 小文字化する。
 * - 'SystemDefaults' は 'system default' にする。
 */
export function formatScope(scope: string): string {
  if (scope === 'SystemDefaults') {
    return 'system default';
  }
  return scope.toLowerCase();
}

/**
 * Chain scheduler for settings migrations.
 *
 * The MigrationScheduler orchestrates multiple migrations in sequence,
 * delegating version detection to each individual migration via `shouldMigrate`.
 * It has no centralized version logic - migrations self-determine applicability.
 *
 * Key characteristics:
 * - Linear chain execution: migrations are applied in registration order
 * - Idempotent: already-migrated versions return false from shouldMigrate
 * - Adjacent versions only: each migration handles N → N+1
 * - Pure functions: migrations don't modify input objects
 *
 * 日本語
 * 設定の移行処理を順に実行するスケジューラー。
 * MigrationScheduler は、バージョンの判定を各移行処理の `shouldMigrate` に任せる。
 * スケジューラーは共通の判定を持たず、各処理が自分で適用可否を決める。
 * - 登録した順に適用する。
 * - 移行済みのバージョンでは shouldMigrate が false を返すため冪等。
 * - 各移行処理は隣接する N → N+1 の変更だけを扱う。
 * - 移行処理は純粋関数で、渡されたオブジェクトを変更しない。
 */
export class MigrationScheduler {
  /**
   * Creates a new MigrationScheduler with the given migrations.
   *
   *
   * 日本語
   * 指定の移行処理を持つ MigrationScheduler を作る。
   * @param migrations - Array of migrations in execution order (typically ascending version)
   *
   * 実行順の移行処理の配列。通常はバージョンの昇順。
   * @param scope - The scope of settings being migrated
   *
   * 移行対象の設定スコープ
   */
  constructor(
    private readonly migrations: SettingsMigration[],
    private readonly scope: string,
  ) {}

  /**
   * Executes the migration chain on the given settings.
   *
   * Iterates through all registered migrations in order. For each migration:
   * 1. Calls `shouldMigrate` with the current settings
   * 2. If true, calls `migrate` to transform the settings
   * 3. Records the execution
   *
   * The scheduler itself has no version awareness - all version detection
   * is delegated to the individual migrations.
   *
   *
   * 日本語
   * 指定の設定に対して一連の移行を実行する。
   * 登録済みの移行処理を順番にたどり、各処理で次を行う。
   * 1. 現在の設定を渡して `shouldMigrate` を呼ぶ。
   * 2. true なら `migrate` を呼んで設定を変換する。
   * 3. 実行を記録する。
   * スケジューラーはバージョンを判定せず、各移行処理に任せる。
   * @param settings - The settings object to migrate
   *
   * 移行対象の設定オブジェクト
   * @returns MigrationResult containing the final settings, version, and execution log
   *
   * 最終的な設定、バージョン、実行記録を含む MigrationResult。
   */
  migrate(settings: unknown): MigrationResult {
    debugLogger.debug('MigrationScheduler: Starting migration chain');

    let current = settings;
    const executed: Array<{ fromVersion: number; toVersion: number }> = [];
    const allWarnings: string[] = [];

    for (const migration of this.migrations) {
      try {
        if (migration.shouldMigrate(current)) {
          debugLogger.debug(
            `MigrationScheduler: Executing migration ${migration.fromVersion} → ${migration.toVersion}`,
          );

          const formattedScope = formatScope(this.scope);
          const result = migration.migrate(current, formattedScope);
          current = result.settings;
          allWarnings.push(...result.warnings);

          executed.push({
            fromVersion: migration.fromVersion,
            toVersion: migration.toVersion,
          });

          debugLogger.debug(
            `MigrationScheduler: Migration ${migration.fromVersion} → ${migration.toVersion} completed successfully`,
          );
        }
      } catch (error) {
        debugLogger.error(
          `MigrationScheduler: Migration ${migration.fromVersion} → ${migration.toVersion} failed:`,
          error,
        );
        throw error;
      }
    }

    // Determine final version from the settings object
    //
    // 日本語
    // 設定オブジェクトから最終的なバージョンを取得する。
    const finalVersion =
      ((current as Record<string, unknown>)['$version'] as number) ?? 1;

    debugLogger.debug(
      `MigrationScheduler: Migration chain complete. Final version: ${finalVersion}, Executed: ${executed.length} migrations`,
    );

    return {
      settings: current,
      finalVersion,
      executedMigrations: executed,
      warnings: allWarnings,
    };
  }
}
