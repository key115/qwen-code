/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isInternalSecretEnvVar } from './sanitize-child-env.js';

// 【補足】このファイルの役割: 設定ファイル（settings.json）や拡張機能（extension）の設定に書かれた
// `$VAR` / `${VAR}` 形式のプレースホルダーを環境変数の値で展開する。
// 主な呼び出し元: packages/core/src/extension/extensionManager.ts（拡張の MCP 設定など）、
// packages/cli/src/config/hook-approvals.ts（フックコマンド）、packages/harness/cli/src/config/settings.ts。
// セキュリティ上、Qwen 内部の秘密情報の環境変数は展開しない（リポジトリ由来の設定に漏れるのを防ぐ）。

// 【補足】展開時のオプション。`readonly` は代入不可のプロパティ（Java の final フィールドに近い）。
export interface ResolveEnvVarsOptions {
  /**
   * Whether a variable that `customEnv` does not define is taken from
   * `process.env`. Defaults to true.
   *
   * 日本語
   * `customEnv` に定義されていない変数を `process.env` から取るかどうか。既定は true。
   */
  readonly processEnvFallback?: boolean;
}

/**
 * Resolves environment variables in a string.
 * Replaces $VAR_NAME and ${VAR_NAME} with their corresponding environment variable values.
 * If the environment variable is not defined, the original placeholder is preserved.
 *
 * Qwen-internal secrets (see `INTERNAL_SECRET_ENV_VARS`) are never
 * substituted, from `process.env` or from `customEnv`: the settings and
 * extension files this resolves can come from a repository, and a resolved
 * value is baked into hook commands, URLs or MCP configs before child-env
 * sanitization ever applies. Their placeholders are preserved exactly like
 * an unset variable's.
 * Session-ID placeholders are also reserved for per-request custom header
 * expansion, including bare, braced, and case-insensitive spellings.
 *
 * 日本語
 * 文字列中の環境変数を展開する。
 * $VAR_NAME と ${VAR_NAME} を対応する環境変数の値に置き換える。
 * 環境変数が定義されていなければ、元のプレースホルダーをそのまま残す。
 *
 * Qwen 内部の秘密情報（`INTERNAL_SECRET_ENV_VARS` を参照）は、`process.env` からも
 * `customEnv` からも決して置換しない。ここで展開する設定ファイルや拡張機能ファイルは
 * リポジトリ由来のこともあり、展開後の値は子プロセス環境のサニタイズが適用される前に
 * フックコマンド・URL・MCP 設定へ埋め込まれてしまうためである。それらのプレースホルダーは
 * 未設定の変数と全く同じように残される。
 * セッション ID のプレースホルダーも、リクエストごとのカスタムヘッダー展開用に予約されており、
 * 波括弧なし・あり、大文字小文字を問わない表記のいずれも置換しない。
 *
 * 【補足】置換の優先順位: 1) 予約名・秘密変数なら置換しない 2) customEnv 3) process.env
 * （processEnvFallback が false でない場合） 4) どれにもなければ元の文字列のまま。
 *
 * 引数・戻り値（訳）: value はプレースホルダーを含みうる文字列、customEnv は `process.env` より先に
 * 参照される変数、options は `process.env` を参照するかどうか。戻り値は環境変数を展開した文字列。
 *
 * @param value - The string that may contain environment variable placeholders
 * @param customEnv - Variables consulted before `process.env`
 * @param options - Whether `process.env` is consulted at all
 * @returns The string with environment variables resolved
 *
 * @example
 * resolveEnvVarsInString("Token: $API_KEY") // Returns "Token: secret-123"
 * resolveEnvVarsInString("URL: ${BASE_URL}/api") // Returns "URL: https://api.example.com/api"
 * resolveEnvVarsInString("Missing: $UNDEFINED_VAR") // Returns "Missing: $UNDEFINED_VAR"
 */
export function resolveEnvVarsInString(
  value: string,
  customEnv?: Record<string, string>,
  options: ResolveEnvVarsOptions = {},
): string {
  // 【補足】キャプチャグループ 1 が $VAR 形式、グループ 2 が ${VAR} 形式の変数名。
  // replace の第 2 引数のコールバックは一致ごとに呼ばれ、戻り値で置換される。
  const envVarRegex = /\$(?:(\w+)|{([^}]+)})/g; // Find $VAR_NAME or ${VAR_NAME} （$VAR_NAME または ${VAR_NAME} を探す）
  return value.replace(envVarRegex, (match, varName1, varName2) => {
    const varName = varName1 || varName2;
    const normalizedVarName = varName.toUpperCase();
    if (
      normalizedVarName === 'SESSION_ID' ||
      normalizedVarName === 'QWEN_CODE_SESSION_ID' ||
      isInternalSecretEnvVar(varName)
    ) {
      return match;
    }
    if (customEnv && typeof customEnv[varName] === 'string') {
      return customEnv[varName];
    }
    if (
      options.processEnvFallback !== false &&
      process &&
      process.env &&
      typeof process.env[varName] === 'string'
    ) {
      return process.env[varName]!;
    }
    return match;
  });
}

/**
 * Recursively resolves environment variables in an object of any type.
 * Handles strings, arrays, nested objects, and preserves other primitive types.
 * Protected against circular references using a WeakSet to track visited objects.
 *
 * @param obj - The object to process for environment variable resolution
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
 *
 * 日本語
 * 任意の型のオブジェクト内の環境変数を再帰的に展開する。
 * 文字列・配列・入れ子のオブジェクトを処理し、それ以外のプリミティブ型はそのまま保つ。
 * 訪問済みオブジェクトを WeakSet で追跡することで循環参照から保護している。
 * 引数 obj は展開対象のオブジェクト、戻り値は環境変数を展開した新しいオブジェクト（元は変更しない）。
 *
 * 【補足】ジェネリクス `<T>` により、入力と同じ型の値が返る（実際の展開は内部関数で行う）。
 */
export function resolveEnvVarsInObject<T>(
  obj: T,
  customEnv?: Record<string, string>,
  options: ResolveEnvVarsOptions = {},
): T {
  return resolveEnvVarsInObjectInternal(obj, new WeakSet(), customEnv, options);
}

/**
 * Internal implementation of resolveEnvVarsInObject with circular reference protection.
 *
 * @param obj - The object to process
 * @param visited - WeakSet to track visited objects and prevent circular references
 * @returns A new object with environment variables resolved
 *
 * 日本語（上記の訳）
 * 循環参照保護付きの resolveEnvVarsInObject の内部実装。
 * obj は処理対象、visited は訪問済みオブジェクトを追跡して循環参照を防ぐ WeakSet、
 * 戻り値は環境変数を展開した新しいオブジェクト。
 *
 * 【補足】visited には「現在たどっている経路上」のオブジェクトだけが入る（処理後に delete する）。
 * そのため同じオブジェクトが別の枝から共有参照されているだけなら両方とも展開され、
 * 本当に自分の祖先を指す循環の場合だけ浅いコピーを返して再帰を打ち切る。
 * `as unknown as T` は型を強制変換するための二段キャスト（実行時には何もしない）。
 */
function resolveEnvVarsInObjectInternal<T>(
  obj: T,
  visited: WeakSet<object>,
  customEnv: Record<string, string> | undefined,
  options: ResolveEnvVarsOptions,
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
    return resolveEnvVarsInString(obj, customEnv, options) as unknown as T;
  }

  if (Array.isArray(obj)) {
    // Check for circular reference
    // 循環参照のチェック
    if (visited.has(obj)) {
      // Return a shallow copy to break the cycle
      // 循環を断ち切るため浅いコピーを返す
      return [...obj] as unknown as T;
    }

    visited.add(obj);
    const result = obj.map((item) =>
      resolveEnvVarsInObjectInternal(item, visited, customEnv, options),
    ) as unknown as T;
    visited.delete(obj);
    return result;
  }

  if (typeof obj === 'object') {
    // Check for circular reference
    // 循環参照のチェック
    if (visited.has(obj as object)) {
      // Return a shallow copy to break the cycle
      // 循環を断ち切るため浅いコピーを返す
      return { ...obj } as T;
    }

    visited.add(obj as object);
    const newObj = { ...obj } as T;
    // 【補足】for...in はプロトタイプ継承されたプロパティも列挙するので、hasOwnProperty で
    // 自身のプロパティだけに絞っている（Java の Map の entrySet 走査に近い）。
    for (const key in newObj) {
      if (Object.prototype.hasOwnProperty.call(newObj, key)) {
        newObj[key] = resolveEnvVarsInObjectInternal(
          newObj[key],
          visited,
          customEnv,
          options,
        );
      }
    }
    visited.delete(obj as object);
    return newObj;
  }

  return obj;
}
