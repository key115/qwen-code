/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime で拡張機能のプロセス（MCP サーバー・シェル・プリフライト等）を
// 起動するときの環境変数を組み立てる。親プロセスの環境変数を丸ごと引き継がず、許可リスト
// （PATH・ロケール・タイムゾーン・一時ディレクトリ）だけをコピーすることで、API キーや認証情報などの
// 秘密がデーモンの環境から拡張機能へ漏れるのを防ぐ。
// 呼び出し元: managed-mcp-runtime.ts（MCP サーバー起動）、managed-context-worker.ts（パッケージの
// プリフライトやシェル実行）。

// 【補足】引数: inherited は親の環境変数（通常 process.env）、directory は HOME / USERPROFILE に使う
// ディレクトリ（呼び出し元ではワークスペースや拡張機能の作業ディレクトリ）、extension は拡張機能の定義が
// 指定する追加の環境変数。後に書いたものが優先されるので、extension は HOME も含めて上書きできる。
export function managedExtensionEnvironment(
  inherited: NodeJS.ProcessEnv,
  directory: string,
  extension: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const key of [
    'PATH',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TZ',
    'TMPDIR',
    'TMP',
    'TEMP',
  ]) {
    const value = inherited[key];
    if (value !== undefined) environment[key] = value;
  }
  return {
    ...environment,
    HOME: directory,
    USERPROFILE: directory,
    ...extension,
  };
}
