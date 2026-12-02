/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Environment variable interpolation utilities for HTTP hooks.
 * Provides secure interpolation with whitelist-based access control.
 *
 * 日本語
 * HTTP フック用の環境変数展開ユーティリティ。
 * 許可リスト（ホワイトリスト）方式のアクセス制御で安全に展開する。
 * 【補足】このファイルの役割: HTTP フック（フック発火時に外部 URL へリクエストを送る種類のフック）の URL やヘッダーに
 * `$TOKEN` / `${TOKEN}` のような環境変数参照を書けるようにする。値はネットワーク越しに外へ出るため、
 * フック設定の allowedEnvVars に列挙された変数だけを展開し、Qwen 内部の秘密情報は常に展開しない。
 * 主な呼び出し元: packages/core/src/hooks/httpHookRunner.ts（interpolateUrl / interpolateHeaders）。
 */

import { isInternalSecretEnvVar } from '../utils/sanitize-child-env.js';

/**
 * Strip CR, LF, and NUL bytes from a header value to prevent HTTP header
 * injection (CRLF injection) via env var values or hook-configured header
 * templates. A malicious env var like "token\r\nX-Evil: 1" would otherwise
 * inject a second header into the request.
 *
 * Aligned with Claude Code's sanitizeHeaderValue behavior.
 *
 * 日本語
 * ヘッダー値から CR・LF・NUL バイトを取り除き、環境変数の値やフック設定のヘッダーテンプレート経由の
 * HTTP ヘッダーインジェクション（CRLF インジェクション）を防ぐ。"token\r\nX-Evil: 1" のような悪意ある環境変数があると、
 * そうしなければリクエストに 2 つ目のヘッダーが注入されてしまう。
 * Claude Code の sanitizeHeaderValue の挙動に合わせている。
 */
export function sanitizeHeaderValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\r\n\x00]/g, '');
}

/**
 * Interpolate environment variables in a string value.
 * Only variables in the allowedVars list will be replaced.
 * Variables not in the whitelist will be replaced with empty string.
 *
 * Supports both $VAR_NAME and ${VAR_NAME} syntax.
 *
 * @param value - The string containing environment variable references
 * @param allowedVars - List of allowed environment variable names
 * @returns The interpolated string (sanitized to prevent header injection)
 *
 * 日本語
 * 文字列中の環境変数を展開する。allowedVars に含まれる変数だけを置換し、
 * 許可リストに無い変数は空文字列に置き換える。
 * $VAR_NAME と ${VAR_NAME} の両方の構文に対応する。
 * @param value の訳: 環境変数参照を含む文字列
 * @param allowedVars の訳: 展開を許可する環境変数名のリスト
 * @returns の訳: 展開後の文字列（ヘッダーインジェクション防止のため無害化済み）
 * 【注意: 実装との差異】この JSDoc は下の interpolateEnvVars() の説明だが、間に DANGEROUS_VAR_NAMES の定義が挟まっており、
 * 位置がずれている（JSDoc として関数に関連付かない）。
 */
/**
 * Dangerous variable names that could be used for prototype pollution attacks
 *
 * 日本語
 * プロトタイプ汚染（prototype pollution）攻撃に使われうる危険な変数名。
 */
const DANGEROUS_VAR_NAMES = [
  '__proto__',
  'constructor',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
];

/**
 * Check if a variable name is safe (not a prototype pollution vector)
 *
 * 日本語
 * 変数名が安全か（プロトタイプ汚染の経路にならないか）を確認する。
 */
function isSafeVarName(varName: string): boolean {
  return !DANGEROUS_VAR_NAMES.includes(varName);
}

export function interpolateEnvVars(
  value: string,
  allowedVars: string[],
): string {
  // Match $VAR_NAME or ${VAR_NAME}
  // $VAR_NAME または ${VAR_NAME} にマッチさせる。
  const interpolated = value.replace(
    /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g,
    (match, varName: string) => {
      // Block dangerous variable names to prevent prototype pollution
      // プロトタイプ汚染を防ぐため、危険な変数名をブロックする。
      if (!isSafeVarName(varName)) {
        return '';
      }
      // Qwen-internal secrets are never interpolated, even when the hook
      // config lists them in allowedEnvVars: that whitelist is
      // repo-controlled and the value leaves the process over the network.
      //
      // 日本語
      // Qwen 内部の秘密情報は、フック設定の allowedEnvVars に列挙されていても決して展開しない:
      // その許可リストはリポジトリ側（第三者が書ける設定）で制御でき、値はネットワーク越しにプロセス外へ出るため。
      if (isInternalSecretEnvVar(varName)) {
        return '';
      }
      if (allowedVars.includes(varName)) {
        return process.env[varName] || '';
      }
      // Not in whitelist, replace with empty string for security
      // 許可リストに無いので、安全のため空文字列に置き換える。
      return '';
    },
  );
  // Sanitize to prevent CRLF/NUL header injection
  // CRLF/NUL によるヘッダーインジェクションを防ぐため無害化する。
  // 【補足】URL にも同じ関数が使われるので、URL からも改行・NUL が取り除かれる。
  return sanitizeHeaderValue(interpolated);
}

/**
 * Interpolate environment variables in all header values.
 *
 * @param headers - Record of header name to value
 * @param allowedVars - List of allowed environment variable names
 * @returns New headers record with interpolated values
 *
 * 日本語
 * すべてのヘッダー値で環境変数を展開する。
 * @param headers の訳: ヘッダー名 → 値 の Record
 * @param allowedVars の訳: 展開を許可する環境変数名のリスト
 * @returns の訳: 値を展開した新しいヘッダー Record（元のオブジェクトは変更しない）
 */
export function interpolateHeaders(
  headers: Record<string, string>,
  allowedVars: string[],
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    result[key] = interpolateEnvVars(value, allowedVars);
  }
  return result;
}

/**
 * Interpolate environment variables in a URL.
 *
 * @param url - The URL string containing environment variable references
 * @param allowedVars - List of allowed environment variable names
 * @returns The interpolated URL
 *
 * 日本語
 * URL 内の環境変数を展開する。
 * @param url の訳: 環境変数参照を含む URL 文字列
 * @param allowedVars の訳: 展開を許可する環境変数名のリスト
 * @returns の訳: 展開後の URL
 * 【補足】値の URL エンコードは行わない点に注意（interpolateEnvVars をそのまま呼ぶだけ）。
 */
export function interpolateUrl(url: string, allowedVars: string[]): string {
  return interpolateEnvVars(url, allowedVars);
}

/**
 * Check if a string contains environment variable references.
 *
 * @param value - The string to check
 * @returns True if the string contains env var references
 *
 * 日本語
 * 文字列に環境変数参照が含まれているかを確認する。
 * @param value の訳: 確認する文字列
 * @returns の訳: 環境変数参照を含んでいれば true
 */
export function hasEnvVarReferences(value: string): boolean {
  return /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/.test(value);
}

/**
 * Extract all environment variable names referenced in a string.
 *
 * @param value - The string to extract from
 * @returns Array of environment variable names
 *
 * 日本語
 * 文字列内で参照されているすべての環境変数名を（重複なしで）取り出す。
 * @param value の訳: 取り出し元の文字列
 * @returns の訳: 環境変数名の配列（出現順）
 */
export function extractEnvVarNames(value: string): string[] {
  const matches = value.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g);
  const names: string[] = [];
  for (const match of matches) {
    if (match[1] && !names.includes(match[1])) {
      names.push(match[1]);
    }
  }
  return names;
}
