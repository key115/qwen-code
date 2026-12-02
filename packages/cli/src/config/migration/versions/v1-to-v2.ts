/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingsMigration } from '../types.js';
import {
  CONSOLIDATED_DISABLE_KEYS,
  V1_INDICATOR_KEYS,
  V1_TO_V2_MIGRATION_MAP,
  V1_TO_V2_PRESERVE_DISABLE_MAP,
  V2_CONTAINER_KEYS,
} from './v1-to-v2-shared.js';
import { setNestedPropertySafe } from '../../settingsUtils.js';

/**
 * Heuristic indicators for deciding whether an object is "V1-like".
 *
 * Detection strategy:
 * - A file is considered migratable as V1 when:
 *   1) It is not explicitly versioned as V2+ (`$version` is missing or invalid), and
 *   2) At least one indicator key appears in a legacy-compatible top-level shape.
 * - Indicator list intentionally excludes keys that are valid top-level entries in
 *   both old and new structures to reduce false positives.
 *
 * Shape rule:
 * - Object values for indicator keys are treated as already-nested V2-like content
 *   and do not alone trigger migration.
 * - Primitive/array/null values on indicator keys are treated as legacy V1 signals.
 *
 * 日本語
 * オブジェクトが V1 形式か推定するための目印。
 * 移行可能な V1 と扱うのは、`$version` が未設定または不正で V2 以降と明示されず、
 * 旧形式と互換性のあるトップレベルの形で目印のキーが 1 つ以上存在する場合。
 * 誤検出を減らすため、新旧のどちらでも有効なトップレベルキーは目印の一覧に含めない。
 * 目印のキーの値がオブジェクトなら、すでに入れ子になった V2 相当の内容とみなす。
 * そのキーだけでは移行しない。プリミティブ、配列、null は旧形式の V1 の目印とする。
 */

/**
 * V1 -> V2 migration (structural normalization stage).
 *
 * Migration contract:
 * - Input: settings in legacy V1-like shape (mostly flat, may contain mixed partial V2).
 * - Output: V2-compatible nested structure with `$version: 2`.
 * - No semantic inversion of disable* naming in this stage.
 *
 * Data-preservation strategy:
 * - Prefer transforming known keys into canonical V2 locations.
 * - Preserve unrecognized keys verbatim.
 * - Preserve parent-path scalar values when nested writes would collide with them.
 * - Preserve/merge existing partial V2 objects where safe.
 *
 * This class intentionally optimizes for backward compatibility and non-destructive
 * behavior over aggressive normalization.
 *
 * 日本語
 * V1 から V2 への移行で、設定の構造を正規化する。
 * 入力は旧 V1 相当の設定。おおむね平坦だが、一部が V2 の形になっている場合もある。
 * `$version: 2` を持つ V2 互換の入れ子に変換する。この段階では disable* の意味を反転しない。
 * - 既知のキーは V2 の正規の位置に移す。
 * - 未知のキーはそのまま残す。
 * - 入れ子への書き込みと衝突する親パスのスカラー値は保持する。
 * - 一部が V2 形式の既存オブジェクトは、安全に扱える場合は保持またはマージする。
 * 後方互換性を保ち、既存データを失わせないことを、構造の正規化より優先する。
 */
export class V1ToV2Migration implements SettingsMigration {
  readonly fromVersion = 1;
  readonly toVersion = 2;

  /**
   * Determines whether this migration should execute.
   *
   * Decision strategy:
   * - Hard-stop when `$version` is a number >= 2 (already V2+).
   * - Otherwise, scan indicator keys and trigger only when at least one indicator is
   *   still in legacy top-level shape (primitive/array/null).
   *
   * Mixed-shape tolerance:
   * - Files that are partially migrated are supported; V2-like object-valued indicators
   *   are ignored while legacy-shaped indicators can still trigger migration.
   *
   * 日本語
   * この移行処理を実行するか判断する。
   * `$version` が 2 以上の数値なら、すでに V2 以降なので実行しない。
   * それ以外は目印のキーを調べ、少なくとも 1 つがトップレベルに残る旧形式
   * （プリミティブ、配列、null）の場合だけ移行する。
   * 一部が移行済みのファイルにも対応する。V2 相当のオブジェクト値は無視し、残る旧形式のキーで移行を判断する。
   */
  shouldMigrate(settings: unknown): boolean {
    if (typeof settings !== 'object' || settings === null) {
      return false;
    }

    const s = settings as Record<string, unknown>;

    // If $version exists and is a number >= 2, it's not V1
    //
    // 日本語
    // $version が 2 以上の数値なら V1 ではない。
    const version = s['$version'];
    if (typeof version === 'number' && version >= 2) {
      return false;
    }

    // Check for V1 indicator keys with primitive values
    // A setting is considered V1 if ANY indicator key has a primitive value
    // (string, number, boolean, null, or array) at the top level.
    // Keys with object values are skipped as they may already be in V2 format.
    //
    // 日本語
    // プリミティブ値を持つ V1 の目印のキーがあるか確認する。
    // トップレベルの目印のキーが 1 つでも
    // 文字列、数値、真偽値、null、配列なら、設定を V1 とみなす。
    // 値がオブジェクトのキーはすでに V2 形式の可能性があるため飛ばす。
    return V1_INDICATOR_KEYS.some((key) => {
      if (!(key in s)) {
        return false;
      }
      const value = s[key];
      // Skip keys with object values - they may already be in V2 nested format
      // But don't let them block migration of other keys
      //
      // 日本語
      // 値がオブジェクトのキーはすでに V2 の入れ子の形式かもしれないので飛ばす。
      // そのキーを理由に、ほかのキーの移行まで止めない。
      if (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value)
      ) {
        // This key appears to be in V2 format, skip it but continue
        // checking other keys
        //
        // 日本語
        // このキーは V2 形式と判断して飛ばすが、
        // ほかのキーの確認は続ける。
        return false;
      }
      // Found a key with primitive value - this is V1 format
      //
      // 日本語
      // プリミティブ値を持つキーが見つかったため、V1 形式と判定する。
      return true;
    });
  }

  /**
   * Performs non-destructive V1 -> V2 transformation.
   *
   * Detailed strategy:
   * 1) Relocate known V1 keys using `V1_TO_V2_MIGRATION_MAP`.
   *    - If a source value is already an object and maps to a child path of itself
   *      (partial V2 shape), merge child properties into target path.
   * 2) Relocate disable* keys into V2 disable* locations.
   *    - Consolidated keys (`disableAutoUpdate`, `disableUpdateNag`): normalize to
   *      boolean with stable-compatible presence semantics (`value === true`).
   *    - Other disable* keys: migrate only boolean values.
   * 3) Preserve `mcpServers` top-level placement.
   * 4) Carry over remaining keys:
   *    - If a key is parent of migrated nested paths, merge unprocessed object children.
   *    - If parent value is non-object, preserve that scalar/array/null as-is.
   *    - Otherwise copy untouched key/value.
   * 5) Stamp `$version = 2`.
   *
   * The method is pure with respect to input mutation.
   *
   * 日本語
   * データを失わず V1 から V2 に変換する。
   * 1. `V1_TO_V2_MIGRATION_MAP` を使い、既知の V1 キーを移す。元の値がすでにオブジェクトで、
   *    自分の子パスに対応する場合（一部が V2 の形）は、移動先に子プロパティをマージする。
   * 2. disable* キーを V2 の disable* の位置へ移す。統合対象の `disableAutoUpdate` と `disableUpdateNag` は
   *    旧安定版の動作に合わせ、存在する値が `value === true` の場合だけ true にする。
   *    ほかの disable* キーは、真偽値の場合だけ移行する。
   * 3. `mcpServers` はトップレベルのまま保持する。
   * 4. 残りのキーを引き継ぐ。移行済みの入れ子の親は、未処理の子プロパティをマージする。
   *    親の値がオブジェクトでない場合、スカラー、配列、null はそのまま残す。ほかのキーと値もそのままコピーする。
   * 5. `$version = 2` を設定する。
   * 入力オブジェクトは変更しない。
   */
  migrate(
    settings: unknown,
    _scope: string,
  ): { settings: unknown; warnings: string[] } {
    if (typeof settings !== 'object' || settings === null) {
      throw new Error('Settings must be an object');
    }

    const source = settings as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    const processedKeys = new Set<string>();
    const warnings: string[] = [];

    // Step 1: Map known V1 keys to V2 nested paths
    //
    // 日本語
    // 手順 1。既知の V1 キーを V2 の入れ子のパスに移す。
    for (const [v1Key, v2Path] of Object.entries(V1_TO_V2_MIGRATION_MAP)) {
      if (v1Key in source) {
        const value = source[v1Key];

        // Safety check: If this key is a V2 container (like 'model') and it's
        // already an object, it's likely already in V2 format. Skip migration
        // to prevent double-nesting (e.g., model.name.name).
        //
        // 日本語
        // 安全のため、対象が 'model' などの V2 コンテナーで、
        // 値がすでにオブジェクトなら V2 形式とみなして移行を省く。
        // model.name.name のような二重の入れ子を防ぐ。
        if (
          V2_CONTAINER_KEYS.has(v1Key) &&
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value)
        ) {
          // This is already a V2 container, carry it over as-is
          //
          // 日本語
          // すでに V2 のコンテナーなので、そのまま引き継ぐ。
          result[v1Key] = value;
          processedKeys.add(v1Key);
          continue;
        }

        // If value is already an object and the path matches the key,
        // it might be a partial V2 structure. Merge its contents.
        //
        // 日本語
        // 値がすでにオブジェクトでパスがキーと一致する場合、
        // 一部が V2 形式になっている可能性があるため、中身をマージする。
        if (
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value) &&
          v2Path.startsWith(v1Key + '.')
        ) {
          // Merge nested properties from this partial V2 structure
          //
          // 日本語
          // 一部が V2 形式の構造から、入れ子のプロパティをマージする。
          for (const [nestedKey, nestedValue] of Object.entries(value)) {
            setNestedPropertySafe(
              result,
              `${v2Path}.${nestedKey}`,
              nestedValue,
            );
          }
        } else {
          setNestedPropertySafe(result, v2Path, value);
        }
        processedKeys.add(v1Key);
      }
    }

    // Step 2: Map V1 disable* keys to V2 nested disable* paths
    //
    // 日本語
    // 手順 2。V1 の disable* キーを V2 の入れ子の disable* パスに移す。
    for (const [v1Key, v2Path] of Object.entries(
      V1_TO_V2_PRESERVE_DISABLE_MAP,
    )) {
      if (v1Key in source) {
        const value = source[v1Key];
        if (CONSOLIDATED_DISABLE_KEYS.has(v1Key)) {
          // Preserve stable behavior: consolidated keys use presence semantics.
          // Only literal true remains true; all other present values become false.
          //
          // 日本語
          // 統合するキーは、値の有無に関する旧安定版の動作を維持する。
          // リテラルの true だけが true のままになり、ほかの設定済みの値はすべて false になる。
          setNestedPropertySafe(result, v2Path, value === true);
        } else if (typeof value === 'boolean') {
          // Non-consolidated disable* keys only migrate when explicitly boolean.
          //
          // 日本語
          // 統合対象外の disable* キーは、明示的な真偽値の場合だけ移行する。
          setNestedPropertySafe(result, v2Path, value);
        }
        processedKeys.add(v1Key);
      }
    }

    // Step 3: Preserve mcpServers at the top level
    //
    // 日本語
    // 手順 3。mcpServers をトップレベルに残す。
    if ('mcpServers' in source) {
      result['mcpServers'] = source['mcpServers'];
      processedKeys.add('mcpServers');
    }

    // Step 4: Carry over any unrecognized keys (including unknown nested objects)
    // Important: Skip keys that are parent paths of already-migrated properties
    // to avoid overwriting merged structures (e.g., 'ui' should not overwrite 'ui.theme')
    //
    // 日本語
    // 手順 4。認識されないキーを、未知の入れ子のオブジェクトも含めて引き継ぐ。
    // すでに移行したプロパティの親パスにあたるキーは飛ばす。
    // たとえば 'ui' で 'ui.theme' など、マージ済みの構造を上書きさせないため。
    for (const key of Object.keys(source)) {
      if (!processedKeys.has(key)) {
        // Check if this key is a parent of any already-migrated path
        //
        // 日本語
        // このキーが、すでに移行したパスの親か確認する。
        const isParentOfMigratedPath = Array.from(processedKeys).some(
          (processedKey) => {
            // Get the v2 path for this processed key
            //
            // 日本語
            // 処理済みのキーに対応する v2 のパスを取得する。
            const v2Path =
              V1_TO_V2_MIGRATION_MAP[processedKey] ||
              V1_TO_V2_PRESERVE_DISABLE_MAP[processedKey];
            if (!v2Path) return false;
            // Check if the v2 path starts with this key + '.'
            //
            // 日本語
            // v2 のパスがこのキーと '.' で始まるか確認する。
            return v2Path.startsWith(key + '.');
          },
        );

        if (isParentOfMigratedPath) {
          // This key is a parent of an already-migrated path
          // Merge its unprocessed children instead of overwriting
          //
          // 日本語
          // このキーはすでに移行したパスの親にあたる。
          // 上書きせず、未処理の子をマージする。
          const existingValue = source[key];
          if (
            typeof existingValue === 'object' &&
            existingValue !== null &&
            !Array.isArray(existingValue)
          ) {
            for (const [nestedKey, nestedValue] of Object.entries(
              existingValue,
            )) {
              // Only merge if this nested key wasn't already processed
              //
              // 日本語
              // この入れ子のキーが未処理の場合だけマージする。
              const fullNestedPath = `${key}.${nestedKey}`;
              const wasProcessed = Array.from(processedKeys).some(
                (processedKey) => {
                  const v2Path =
                    V1_TO_V2_MIGRATION_MAP[processedKey] ||
                    V1_TO_V2_PRESERVE_DISABLE_MAP[processedKey];
                  return v2Path === fullNestedPath;
                },
              );
              if (!wasProcessed) {
                setNestedPropertySafe(result, fullNestedPath, nestedValue);
              }
            }
          } else {
            // Preserve non-object parent values to match legacy overwrite semantics.
            //
            // 日本語
            // 旧形式の上書き動作とそろえるため、オブジェクトでない親の値を保持する。
            result[key] = source[key];
          }
        } else {
          // Not a parent path, safe to copy as-is
          //
          // 日本語
          // 親パスではないので、そのままコピーできる。
          result[key] = source[key];
        }
      }
    }

    // Step 5: Set version to 2
    //
    // 日本語
    // 手順 5。バージョンを 2 に設定する。
    result['$version'] = 2;

    return { settings: result, warnings };
  }
}

/** Singleton instance of V1→V2 migration （V1 → V2 の移行処理の単一インスタンス。） */
export const v1ToV2Migration = new V1ToV2Migration();
