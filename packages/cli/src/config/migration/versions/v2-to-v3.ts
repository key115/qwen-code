/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingsMigration } from '../types.js';
import {
  deleteNestedPropertySafe,
  getNestedProperty,
  setNestedPropertySafe,
} from '../../settingsUtils.js';

/**
 * Path mapping for boolean polarity migration (V2 disable* -> V3 enable*).
 *
 * Strategy:
 * - For each mapped path, values are normalized before migration:
 *   - boolean values are accepted directly
 *   - string values "true"/"false" (case-insensitive, trim-aware) are coerced
 *   - all other present values are treated as invalid
 * - Transformation is inversion-based: disable=true -> enable=false, disable=false -> enable=true.
 * - Deprecated disable* keys are removed whenever present (valid or invalid).
 * - Invalid values do not create enable* keys and produce warnings.
 *
 * 日本語
 * V2 の disable* から V3 の enable* に真偽を反転する際のパスの対応表。
 * - 各パスで移行前に値を正規化する。真偽値はそのまま受け付け、文字列の "true" と "false" は
 *   大文字小文字を区別せず前後の空白を除いて変換する。それ以外の指定済みの値は不正。
 * - disable=true は enable=false、disable=false は enable=true に反転する。
 * - 旧 disable* キーは、値が正しいかにかかわらず、存在すれば削除する。
 * - 不正な値では enable* キーを作らず、警告を出す。
 */
const V2_TO_V3_BOOLEAN_MAP: Record<string, string> = {
  'general.disableAutoUpdate': 'general.enableAutoUpdate',
  'general.disableUpdateNag': 'general.enableAutoUpdate',
  'ui.accessibility.disableLoadingPhrases':
    'ui.accessibility.enableLoadingPhrases',
  'context.fileFiltering.disableFuzzySearch':
    'context.fileFiltering.enableFuzzySearch',
  'model.generationConfig.disableCacheControl':
    'model.generationConfig.enableCacheControl',
};

/**
 * Consolidated old paths that collapse into one V3 field.
 *
 * Current policy:
 * - `general.disableAutoUpdate` and `general.disableUpdateNag` both drive
 *   `general.enableAutoUpdate`.
 * - If any valid normalized source is true, target becomes false.
 * - If at least one valid normalized source exists, consolidated target is emitted.
 * - Invalid present values are removed and warned, and do not contribute to target calculation.
 *
 * 日本語
 * V3 の 1 つのフィールドへ統合する旧パス。
 * - `general.disableAutoUpdate` と `general.disableUpdateNag` はどちらも `general.enableAutoUpdate` に影響する。
 * - 正規化後の有効な値が 1 つでも true なら、移行先の値は false。
 * - 有効な値が 1 つでもあれば、統合先のキーを作る。
 * - 存在する不正値は除去して警告し、統合値の計算には使わない。
 */
const CONSOLIDATED_V2_PATHS: Record<string, string[]> = {
  'general.enableAutoUpdate': [
    'general.disableAutoUpdate',
    'general.disableUpdateNag',
  ],
};

/**
 * Normalizes deprecated disable* values for migration.
 *
 * Returns:
 * - `isPresent=false` when the path does not exist
 * - `isPresent=true, isValid=true` when value is boolean or coercible string
 * - `isPresent=true, isValid=false` for invalid values (number/object/array/null/other strings)
 *
 * 日本語
 * 移行のために、非推奨の disable* の値を正規化する。
 * - パスが存在しない場合は `isPresent=false`。
 * - 真偽値または変換できる文字列の場合は `isPresent=true, isValid=true`。
 * - 数値、オブジェクト、配列、null、その他の文字列の場合は `isPresent=true, isValid=false`。
 */
function normalizeDisableValue(value: unknown): {
  isPresent: boolean;
  isValid: boolean;
  booleanValue?: boolean;
} {
  if (value === undefined) {
    return { isPresent: false, isValid: false };
  }
  if (typeof value === 'boolean') {
    return { isPresent: true, isValid: true, booleanValue: value };
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') {
      return { isPresent: true, isValid: true, booleanValue: true };
    }
    if (normalized === 'false') {
      return { isPresent: true, isValid: true, booleanValue: false };
    }
  }
  return { isPresent: true, isValid: false };
}

/**
 * V2 -> V3 migration (boolean polarity normalization stage).
 *
 * Migration contract:
 * - Input: V2 settings object (`$version: 2`).
 * - Output: `$version: 3` with deprecated disable* fields removed and
 *   valid values migrated to enable* equivalents.
 *
 * Compatibility strategy:
 * - Accept boolean values and coercible strings "true"/"false".
 * - Remove invalid deprecated values (rather than preserving them).
 * - Emit warnings for each removed invalid deprecated key.
 * - Always bump version to 3 so future loads are idempotent and skip repeated checks.
 *
 * 日本語
 * V2 から V3 への移行で真偽値の向きを正規化する。
 * 入力は V2 の設定オブジェクト（`$version: 2`）。出力は、非推奨の disable* を除き、
 * 有効な値を対応する enable* に移した `$version: 3` の設定。
 * - 真偽値と、変換可能な文字列の "true" と "false" を受け付ける。
 * - 非推奨のキーにある不正値は残さず、除去したキーごとに警告する。
 * - バージョンは必ず 3 に進める。次回以降も結果は同じになり、確認を繰り返さない。
 */
export class V2ToV3Migration implements SettingsMigration {
  readonly fromVersion = 2;
  readonly toVersion = 3;

  /**
   * Migration trigger rule.
   *
   * Execute only when `$version === 2`.
   * This includes V2 files with no migratable disable* booleans so that version
   * metadata still advances to 3.
   *
   * 日本語
   * 移行の実行条件。
   * `$version === 2` の場合だけ実行する。移行できる disable* の真偽値がなくても、
   * バージョンのメタデータを 3 に進めるために実行する。
   */
  shouldMigrate(settings: unknown): boolean {
    if (typeof settings !== 'object' || settings === null) {
      return false;
    }

    const s = settings as Record<string, unknown>;

    // Migrate if $version is 2
    //
    // 日本語
    // $version が 2 なら移行する。
    return s['$version'] === 2;
  }

  /**
   * Applies V2 -> V3 transformation with deterministic deprecated-key cleanup.
   *
   * Detailed strategy:
   * 1) Clone input.
   * 2) Process consolidated paths first:
   *    - Inspect each source path.
   *    - Normalize each present value (boolean / coercible string / invalid).
   *    - Always delete present deprecated source key.
   *    - Valid normalized values contribute to aggregate.
   *    - Invalid values emit warnings.
   *    - Emit consolidated target when at least one valid source was consumed.
   * 3) Process remaining one-to-one mappings:
   *    - For each unmapped source, normalize value.
   *    - If valid -> delete old key and write inverted target.
   *    - If invalid -> delete old key and emit warning.
   * 4) Set `$version = 3`.
   *
   * Guarantees:
   * - Input object is not mutated.
   * - Valid migration and invalid cleanup are deterministic.
   * - Deprecated disable* keys are not retained after migration.
   *
   * 日本語
   * V2 から V3 へ変換し、一定の規則で非推奨のキーを取り除く。
   * 1. 入力のコピーを作る。
   * 2. 先に統合対象の各パスを調べる。存在する値を真偽値、変換可能な文字列、不正値に分け、旧キーは必ず削除する。
   *    正規化した有効な値だけを集計し、不正値は警告する。有効な値を使った場合だけ統合先のキーを作る。
   * 3. 残った 1 対 1 の対応では、移行元の値を正規化する。旧キーを削除し、有効なら反転した値を移行先に書き、
   *    不正なら警告する。
   * 4. `$version = 3` を設定する。
   * 入力は変更しない。有効な値の移行と不正な値の除去は毎回同じ結果になり、非推奨の disable* は残らない。
   */
  migrate(
    settings: unknown,
    scope: string,
  ): { settings: unknown; warnings: string[] } {
    if (typeof settings !== 'object' || settings === null) {
      throw new Error('Settings must be an object');
    }

    // Deep clone to avoid mutating input
    //
    // 日本語
    // 入力を変更しないように深いコピーを作る。
    const result = structuredClone(settings) as Record<string, unknown>;
    const processedPaths = new Set<string>();
    const warnings: string[] = [];

    // Step 1: Handle consolidated paths (multiple old paths → single new path)
    // Policy: if ANY of the old disable* settings is true, the new enable* should be false
    //
    // 日本語
    // 手順 1。複数の旧パスを 1 つの新しいパスへ統合する。
    // 古い disable* の設定が 1 つでも true なら、新しい enable* は false にする。
    for (const [newPath, oldPaths] of Object.entries(CONSOLIDATED_V2_PATHS)) {
      let hasAnyDisable = false;
      let hasAnyBooleanValue = false;

      for (const oldPath of oldPaths) {
        const oldValue = getNestedProperty(result, oldPath);
        const normalized = normalizeDisableValue(oldValue);
        if (!normalized.isPresent) {
          continue;
        }

        deleteNestedPropertySafe(result, oldPath);
        processedPaths.add(oldPath);

        if (normalized.isValid) {
          hasAnyBooleanValue = true;
          if (normalized.booleanValue === true) {
            hasAnyDisable = true;
          }
        } else {
          warnings.push(
            `Removed deprecated setting '${oldPath}' from ${scope} settings because the value is invalid. Expected boolean.`,
          );
        }
      }

      if (hasAnyBooleanValue) {
        // enableAutoUpdate = !hasAnyDisable (if any disable* was true, enable should be false)
        //
        // 日本語
        // enableAutoUpdate = !hasAnyDisable。disable* が 1 つでも true なら enable は false。
        setNestedPropertySafe(result, newPath, !hasAnyDisable);
      }
    }

    // Step 2: Handle remaining individual disable* → enable* mappings
    //
    // 日本語
    // 手順 2。残りの個別の disable* → enable* の対応を処理する。
    for (const [oldPath, newPath] of Object.entries(V2_TO_V3_BOOLEAN_MAP)) {
      if (processedPaths.has(oldPath)) {
        continue;
      }

      const oldValue = getNestedProperty(result, oldPath);
      const normalized = normalizeDisableValue(oldValue);
      if (!normalized.isPresent) {
        continue;
      }

      deleteNestedPropertySafe(result, oldPath);
      if (normalized.isValid) {
        // Set new property with inverted value
        //
        // 日本語
        // 反転した値を新しいプロパティに設定する。
        setNestedPropertySafe(result, newPath, !normalized.booleanValue);
      } else {
        warnings.push(
          `Removed deprecated setting '${oldPath}' from ${scope} settings because the value is invalid. Expected boolean or string "true"/"false".`,
        );
      }
    }

    // Step 3: Always update version to 3
    //
    // 日本語
    // 手順 3。バージョンは必ず 3 に更新する。
    result['$version'] = 3;

    return { settings: result, warnings };
  }
}

/** Singleton instance of V2→V3 migration （V2 → V3 の移行処理の単一インスタンス。） */
export const v2ToV3Migration = new V2ToV3Migration();
