/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isSettingsPath } from '@qwen-code/core';
import { formatValidationError } from './settings-validation.js';
import { normalizeLegacySettingsShape } from './settingsCompatibility.js';
import type { SettingsDefinition } from '@qwen-code/resource';

/**
 * Creates a settings content validator callback suitable for
 * `Config.setSettingsContentValidator()`.
 *
 * The returned function:
 *  1. Checks whether the target file is a settings path.
 *  2. Parses the proposed content as JSON.
 *  3. Validates the parsed object against the settings Zod schema.
 *  4. Returns a human-readable error string on failure, or null if OK.
 */
// `Config.setSettingsContentValidator()` に
// 渡せる、設定内容の検証用コールバックを作る。
// 返す関数は次の処理を行う。
// 1. 対象ファイルが設定ファイルのパスであるかを調べる。
// 2. 変更予定の内容を JSON として解析する。
// 3. 解析したオブジェクトを設定の Zod スキーマで検証する。
// 4. 失敗時は人が読めるエラー文字列、成功時は null を返す。
export function createSettingsContentValidator(
  validation: SettingsDefinition['validation'],
): (filePath: string, content: string) => string | null {
  return (filePath: string, content: string): string | null => {
    if (!isSettingsPath(filePath)) {
      return null;
    }

    // Parse JSON
    // JSON を解析する。
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (e) {
      return `Invalid JSON in settings file: ${e instanceof Error ? e.message : String(e)}`;
    }

    // Must be an object
    // オブジェクトでなければならない。
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return 'Settings file must contain a JSON object.';
    }
    normalizeLegacySettingsShape(parsed as Record<string, unknown>);

    // Validate against schema
    // スキーマに照らして検証する。
    const result = validation.safeParse(parsed);
    if (!result.success && result.error) {
      return formatValidationError(result.error, filePath, parsed);
    }

    return null;
  };
}
