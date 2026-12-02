/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Export types
//
// 日本語
// 型をエクスポートする。
export type { SettingsMigration, MigrationResult } from './types.js';

// Export scheduler
//
// 日本語
// スケジューラーをエクスポートする。
export { MigrationScheduler } from './scheduler.js';

// Export migrations
//
// 日本語
// 移行処理をエクスポートする。
export { v1ToV2Migration, V1ToV2Migration } from './versions/v1-to-v2.js';
export { v2ToV3Migration, V2ToV3Migration } from './versions/v2-to-v3.js';
export { v3ToV4Migration, V3ToV4Migration } from './versions/v3-to-v4.js';
export { v5ToV4Migration, V5ToV4Migration } from './versions/v5-to-v4.js';

// Import settings version from single source of truth
//
// 日本語
// 設定バージョンは正規の定義元からインポートする。
import { SETTINGS_VERSION } from '../settings.js';

// Ordered array of all migrations for use with MigrationScheduler
// Each migration handles one version transition (N → N+1)
// Order matters: migrations must be sorted by ascending version
//
// 日本語
// MigrationScheduler で使用する、すべての移行処理の順序付き配列。
// 各移行は 1 バージョン分（N → N+1）を処理する。
// 移行処理はバージョン番号の昇順に並べる必要がある。
import { v1ToV2Migration } from './versions/v1-to-v2.js';
import { v2ToV3Migration } from './versions/v2-to-v3.js';
import { v3ToV4Migration } from './versions/v3-to-v4.js';
import { v5ToV4Migration } from './versions/v5-to-v4.js';
import { MigrationScheduler } from './scheduler.js';
import type { MigrationResult, SettingsMigration } from './types.js';

/**
 * Ordered array of all settings migrations.
 * Use this with MigrationScheduler to run the full migration chain.
 *
 *
 * 日本語
 * 設定の移行処理を実行順に並べた配列。MigrationScheduler に渡して一連の移行を実行する。
 * @example
 * ```typescript
 * const scheduler = new MigrationScheduler(ALL_MIGRATIONS);
 * const result = scheduler.migrate(settings);
 * ```
 */
export const ALL_MIGRATIONS = [
  v1ToV2Migration,
  v2ToV3Migration,
  v3ToV4Migration,
] as const;

/**
 * Downgrade migrations: transforms that bring settings written by a *newer*
 * app version back down to SETTINGS_VERSION. These are intentionally NOT part
 * of the ascending forward chain in {@link ALL_MIGRATIONS}.
 *
 * `v5 -> v4` was added when reverting #5089 (the Protocol/ProviderConfig
 * refactor). Settings already migrated to `$version: 5` carry a modelProviders
 * shape the reverted code cannot read, so they must be converged back to v4.
 *
 * 日本語
 * 新しいバージョンのアプリが書いた設定を SETTINGS_VERSION まで戻す移行処理。
 * {@link ALL_MIGRATIONS} の昇順の移行処理には含めない。
 * `v5 -> v4` は、#5089 の Protocol／ProviderConfig の変更を取り消したときに追加した。
 * `$version: 5` に移行済みの設定は、元に戻したコードでは読めない modelProviders の構造を持つため、v4 に戻す必要がある。
 */
export const DOWNGRADE_MIGRATIONS = [v5ToV4Migration] as const;

/**
 * Every migration needed to converge any settings file onto SETTINGS_VERSION,
 * whether by upgrading older versions or downgrading newer ones. The scheduler
 * applies each one only when its own `shouldMigrate` matches, so combining the
 * forward and downgrade sets is safe regardless of the input version.
 *
 * 日本語
 * 古い設定を更新する場合も新しい設定を戻す場合も、設定ファイルを SETTINGS_VERSION に
 * そろえるために必要なすべての移行処理。スケジューラーは各処理の `shouldMigrate` が成立した場合だけ
 * 実行するので、入力バージョンにかかわらず更新用とダウングレード用の処理をまとめられる。
 */
const CONVERGENCE_MIGRATIONS: SettingsMigration[] = [
  ...ALL_MIGRATIONS,
  ...DOWNGRADE_MIGRATIONS,
];

/**
 * Convenience function that runs all migrations on the given settings.
 * This is the primary entry point for settings migration.
 *
 *
 * 日本語
 * 設定の移行をまとめて実行するための主要な入り口。
 * @param settings - The settings object to migrate
 *
 * 移行対象の設定オブジェクト
 * @param scope - The scope of settings being migrated
 *
 * 移行対象の設定スコープ
 * @returns MigrationResult containing the final settings, version, and execution log
 *
 *
 * 最終的な設定、バージョン、実行記録を含む MigrationResult。
 * @example
 * ```typescript
 * const result = runMigrations(settings, 'User');
 * if (result.executedMigrations.length > 0) {
 *   console.log(`Migrated from version ${result.executedMigrations[0].fromVersion} to ${result.finalVersion}`);
 * }
 * ```
 */
export function runMigrations(
  settings: unknown,
  scope: string,
): MigrationResult {
  const scheduler = new MigrationScheduler([...CONVERGENCE_MIGRATIONS], scope);
  return scheduler.migrate(settings);
}

/**
 * Checks if the given settings need migration.
 * Returns true only if at least one registered migration would be applied.
 *
 * This function checks:
 * 1. If $version field exists and is a number:
 *    - Returns false only when $version === SETTINGS_VERSION (already current)
 *    - Otherwise (a lower OR higher version) returns true only when at least
 *      one migration can execute for the current settings shape. A version
 *      above SETTINGS_VERSION deliberately falls through here rather than being
 *      short-circuited, so downgrade migrations (e.g. v5 -> v4) can still apply.
 * 2. If $version field is missing or invalid:
 *    - Uses fallback logic by checking individual migrations
 *
 * Note:
 * - Legacy numeric versions that have no executable migrations are handled by
 *   the settings loader via version normalization (bump metadata to current).
 *
 *
 * 日本語
 * 指定した設定の移行が必要か調べる。登録済みの移行を 1 つでも実行できる場合に限り true を返す。
 * 1. $version が有効な数値の場合は、$version === SETTINGS_VERSION ならすでに最新なので false。
 *    それより古くても新しくても、現在の設定構造に適用できる処理があれば true。
 *    SETTINGS_VERSION より新しい場合もここで打ち切らず、v5 -> v4 などのダウングレードを適用できるようにする。
 * 2. $version がないか不正なら、個別の移行処理を調べる。
 * 実行可能な移行がない旧バージョンの数値は、設定ローダーがメタデータだけを現在の値へ更新する。
 * @param settings - The settings object to check
 *
 * 確認対象の設定オブジェクト
 * @returns true if migration is needed, false otherwise
 *
 * 移行が必要なら true、不要なら false。
 */
export function needsMigration(settings: unknown): boolean {
  if (typeof settings !== 'object' || settings === null) {
    return false;
  }

  const s = settings as Record<string, unknown>;
  const version = s['$version'];
  const hasApplicableMigration = CONVERGENCE_MIGRATIONS.some((migration) =>
    migration.shouldMigrate(settings),
  );

  // If $version is a valid number, use version comparison
  //
  // 日本語
  // $version が有効な数値ならバージョンを比較する。
  if (typeof version === 'number') {
    // Already at the target version — nothing to do. A version above
    // SETTINGS_VERSION is NOT short-circuited here: a downgrade migration
    // (e.g. v5 -> v4) may still apply, so fall through to the guardrail.
    //
    // 日本語
    // 対象のバージョンに達していれば、処理は不要。
    // SETTINGS_VERSION より新しい場合はここで止めない。ダウングレード
    // （v5 -> v4 など）が適用できる可能性があるため、次の確認に進む。
    if (version === SETTINGS_VERSION) {
      return false;
    }
    // Guardrail: only report migration-needed if at least one migration can execute.
    //
    // 日本語
    // 実行可能な移行が少なくとも 1 つある場合だけ、移行が必要と報告する。
    return hasApplicableMigration;
  }

  // If $version exists but is not a number (invalid), or is missing:
  // Use fallback logic - check if any migration would be applied
  //
  // 日本語
  // $version が数値でないか、存在しない場合。
  // 適用できる移行があるかを個別に調べる。
  return hasApplicableMigration;
}
