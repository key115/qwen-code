/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー設定（command, args, env, url, headers など）の文字列に書かれた
// `${VAR}` 形式の環境変数参照を展開する。harness/cli の commands/mcp/list.ts・get.ts や
// thread-manager/mcp/admin/enterprise.ts などから呼ばれる（core の index.ts から公開）。
//
// 【補足】`${` と `}` の間（`}` 以外の 1 文字以上）をキャプチャする正規表現。末尾の `g` フラグで
// 文字列中の全出現を置換対象にする。
const VAR_PATTERN = /\$\{([^}]+)\}/g;

/**
 * Expand environment variables in MCP config strings.
 * Only recognizes ${VAR} and ${VAR:-default} syntax.
 * Does NOT expand bare $VAR or Windows %VAR%.
 * Unresolved variables (no env value, no default) are left as-is.
 *
 * 日本語
 * MCP 設定の文字列中の環境変数を展開する。
 * 認識するのは `${VAR}` と `${VAR:-default}` の構文のみ。
 * `$VAR`（波括弧なし）や Windows の `%VAR%` は展開しない。
 * 解決できない変数（環境変数に値がなく、デフォルト値もない）はそのまま残す。
 *
 * 【補足】具体例（env = { HOME: '/home/a' } の場合）:
 * - `${HOME}/x` → `/home/a/x`
 * - `${TOKEN:-none}` → `none`（TOKEN 未設定なのでデフォルト値）
 * - `${TOKEN}` → `${TOKEN}`（未解決のまま残す。空文字にしないので設定ミスに気付きやすい）
 * 空文字の環境変数は「値あり」とみなされ、デフォルト値は使われない（シェルの `:-` とは挙動が異なる）。
 *
 * 引数: str = 環境変数のプレースホルダーを含む文字列、env = 環境変数名→値の Record。
 * 戻り値: 展開後の文字列。
 *
 * @param str - The string containing environment variable placeholders.
 * @param env - A record of environment variable names and their values.
 * @returns The expanded string.
 */
export function expandMcpEnvVars(
  str: string,
  env: Record<string, string | undefined>,
): string {
  if (!str) return str;
  // 【補足】replace の第 2 引数に関数を渡すと、マッチごとに呼ばれて戻り値で置換される。
  // 第 1 引数はマッチ全体（未使用なので `_`）、varContent は `${...}` の中身（例: `TOKEN:-none`）。
  return str.replace(VAR_PATTERN, (_: string, varContent: string) => {
    const sepIdx = varContent.indexOf(':-');
    const varName = sepIdx === -1 ? varContent : varContent.slice(0, sepIdx);
    const envValue = env[varName];
    if (envValue !== undefined) return envValue;
    if (sepIdx !== -1) return varContent.slice(sepIdx + 2);
    return '${' + varContent + '}';
  });
}
