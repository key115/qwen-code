/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import { BRAND_FIXED_ENV_PREFIX } from '../brand.js';

/**
 * Resolves environment variables in a string.
 * Replaces $VAR_NAME, ${VAR_NAME}, and ${VAR_NAME:-DEFAULT_VALUE} with their corresponding
 * environment variable values. If the environment variable is not defined and no default
 * value is provided, the original placeholder is preserved.
 *
 * @param value - The string that may contain environment variable placeholders
 * @param customEnv - Optional record of environment variables to use before process.env
 * @returns The string with environment variables resolved
 *
 * @example
 * resolveEnvVarsInString("Token: $API_KEY") // Returns "Token: secret-123"
 * resolveEnvVarsInString("URL: ${BASE_URL}/api") // Returns "URL: https://api.example.com/api"
 * resolveEnvVarsInString("URL: ${MISSING_VAR:-https://default.com}") // Returns "URL: https://default.com"
 * resolveEnvVarsInString("Missing: $UNDEFINED_VAR") // Returns "Missing: $UNDEFINED_VAR"
 */
// 文字列中の環境変数を展開する。
// $VAR_NAME、${VAR_NAME}、
// ${VAR_NAME:-DEFAULT_VALUE} を対応する環境変数の値に置き換える。
// 未定義で既定値の指定もなければ、元のプレースホルダーを残す。
// 引数：value：環境変数のプレースホルダーを含み得る文字列。
// 引数：customEnv：process.env より優先する環境変数の任意の対応表。
// 戻り値：環境変数を展開した文字列。
// 例中の行末には変換後の戻り値を示す。
function resolveEnvVarsInString(
  value: string,
  customEnv?: Record<string, string>,
): string {
  // Regex matches $VAR_NAME, ${VAR_NAME}, and ${VAR_NAME:-DEFAULT_VALUE}
  // $VAR_NAME、${VAR_NAME}、${VAR_NAME:-DEFAULT_VALUE} に一致する正規表現。
  const envVarRegex = /\$(?:(\w+)|{([^}]+?)(?::-([^}]*))?})/g;

  return value.replace(
    envVarRegex,
    (
      match: string,
      varName1?: string,
      varName2?: string,
      defaultValue?: string,
    ): string => {
      const varName: string = varName1 || varName2 || '';

      if (!varName) {
        return match;
      }

      if (customEnv && typeof customEnv[varName] === 'string') {
        return customEnv[varName];
      }
      if (process && process.env && typeof process.env[varName] === 'string') {
        return process.env[varName];
      }
      if (defaultValue !== undefined) {
        return defaultValue;
      }
      return match;
    },
  );
}

/**
 * Recursively resolves environment variables in an object of any type.
 * Handles strings, arrays, nested objects, and preserves other primitive types.
 * Protected against circular references using a WeakSet to track visited objects.
 *
 * @param obj - The object to process for environment variable resolution
 * @param options - Optional configuration
 * @param options.customEnv - Record of environment variables to use before process.env
 * @param options.rootSkipKeys - Top-level object keys whose subtrees should be
 *   left unresolved (e.g. `new Set(['hooks'])` to defer interpolation to a
 *   downstream consumer that enforces its own allowlist).  Only checked at the
 *   root level of `obj`; nested objects with the same key name are still resolved.
 * @returns A new object with environment variables resolved
 *
 * @example
 * const config = {
 *   server: {
 *     host: "$HOST",
 *     port: "${PORT}",
 *     enabled: true,
 *     tags: ["$ENV", "api"]
 *   }
 * };
 * const resolved = resolveEnvVarsInObject(config);
 */
// 任意の型のオブジェクト内で、環境変数を再帰的に展開する。
// 文字列、配列、入れ子のオブジェクトを処理し、それ以外のプリミティブ型はそのまま保つ。
// WeakSet で訪問済みのオブジェクトを追跡し、循環参照による無限の再帰を防ぐ。
// 引数：obj：環境変数の展開対象となるオブジェクト。
// 引数：options：任意の設定。
// 引数：options.customEnv：process.env より優先する環境変数の対応表。
// 引数：options.rootSkipKeys：配下の展開を行わないトップレベルのキー。
// 例えば `new Set(['hooks'])` なら、
// 独自の許可リストを適用する後段の処理に展開を任せる。
// 判定対象は `obj` の直下だけで、入れ子に同名のキーがあっても通常どおり展開する。
// 戻り値：環境変数を展開した新しいオブジェクト。
export function resolveEnvVarsInObject<T>(
  obj: T,
  options?: {
    customEnv?: Record<string, string>;
    rootSkipKeys?: ReadonlySet<string>;
  },
): T {
  return resolveEnvVarsInObjectInternal(
    obj,
    new WeakSet(),
    options?.customEnv,
    options?.rootSkipKeys,
  );
}

/**
 * Internal implementation of resolveEnvVarsInObject with circular reference protection.
 *
 * @param obj - The object to process
 * @param visited - WeakSet to track visited objects and prevent circular references
 * @returns A new object with environment variables resolved
 */
// resolveEnvVarsInObject の内部実装。循環参照を検出して再帰を止める。
// 引数：obj：処理対象のオブジェクト。
// 引数：visited：訪問済みオブジェクトを追跡し、循環参照を防ぐ WeakSet。
// 戻り値：環境変数を展開した新しいオブジェクト。
function resolveEnvVarsInObjectInternal<T>(
  obj: T,
  visited: WeakSet<object>,
  customEnv?: Record<string, string>,
  rootSkipKeys?: ReadonlySet<string>,
): T {
  if (
    obj === null ||
    obj === undefined ||
    typeof obj === 'boolean' ||
    typeof obj === 'number'
  ) {
    return obj;
  }

  if (typeof obj === 'string') {
    return resolveEnvVarsInString(obj, customEnv) as unknown as T;
  }

  if (Array.isArray(obj)) {
    // Check for circular reference
    // 循環参照の有無を確認する。
    if (visited.has(obj)) {
      // Return a shallow copy to break the cycle
      // 浅いコピーを返して循環を断つ。
      return [...obj] as unknown as T;
    }

    visited.add(obj);
    const result = obj.map((item) =>
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return
      resolveEnvVarsInObjectInternal(item, visited, customEnv),
    ) as unknown as T;
    visited.delete(obj);
    return result;
  }

  if (typeof obj === 'object') {
    // Check for circular reference
    // 循環参照の有無を確認する。
    if (visited.has(obj as object)) {
      // Return a shallow copy to break the cycle
      // 浅いコピーを返して循環を断つ。
      return { ...obj } as T;
    }

    visited.add(obj as object);
    const newObj = { ...obj } as T;
    for (const key in newObj) {
      if (Object.prototype.hasOwnProperty.call(newObj, key)) {
        // Defer interpolation for subtrees with their own allowlist-based resolution.
        // 独自の許可リストに基づいて展開する配下の領域は、ここでは展開しない。
        if (rootSkipKeys?.has(key)) {
          continue;
        }
        newObj[key] = resolveEnvVarsInObjectInternal(
          newObj[key],
          visited,
          customEnv,
        );
      }
    }
    visited.delete(obj as object);
    return newObj;
  }

  return obj;
}

/** The caller supplies a project file only when its source and trust allow it. */
// 読み込み元の設定と信頼状態の両方で許可された場合だけ、呼び出し元がプロジェクトのファイルを渡す。
export function loadSettingsEnvironment(
  projectFile: string | undefined,
  userFile: string,
  environment: NodeJS.ProcessEnv,
): void {
  const selected =
    projectFile && existsSync(projectFile) ? projectFile : userFile;
  try {
    const values = parse(readFileSync(selected, 'utf8'));
    const integrationIdEnv = `${BRAND_FIXED_ENV_PREFIX}INTEGRATION_ID`;
    const integrationIdKey =
      process.platform === 'win32'
        ? integrationIdEnv.toUpperCase()
        : integrationIdEnv;
    for (const [key, value] of Object.entries(values)) {
      const normalized = process.platform === 'win32' ? key.toUpperCase() : key;
      if (normalized === integrationIdKey) continue;
      if (!Object.prototype.hasOwnProperty.call(environment, key))
        environment[key] = value;
    }
  } catch {
    /* Missing or unreadable .env files are nonfatal. */
    // .env ファイルが存在しない場合や読めない場合も、処理は続行できる。
  }
}
