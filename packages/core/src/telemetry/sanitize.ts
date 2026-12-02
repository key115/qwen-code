/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Sanitize hook name to remove potentially sensitive information.
 * Extracts the base command name without arguments or full paths.
 *
 * This function protects PII by removing:
 * - Full file paths that may contain usernames
 * - Command arguments that may contain credentials, API keys, tokens
 * - Environment variables with sensitive values
 *
 * Examples:
 * - "/path/to/.gemini/hooks/check-secrets.sh --api-key=abc123" -> "check-secrets.sh"
 * - "python /home/user/script.py --token=xyz" -> "python"
 * - "node index.js" -> "node"
 * - "C:\\Windows\\System32\\cmd.exe /c secret.bat" -> "cmd.exe"
 * - "" or "   " -> "unknown-command"
 *
 * 日本語
 * フック名（コマンド文字列）から機微情報を取り除く。
 * 引数やフルパスを除いた、コマンドのベース名だけを取り出す。
 *
 * この関数は次のものを除去して個人情報（PII）を保護する:
 * - ユーザー名を含みうるフルファイルパス
 * - 認証情報・API キー・トークンを含みうるコマンド引数
 * - 機微な値を持つ環境変数
 *
 * 例: 上記の英語の Examples を参照（パスならベース名、そうでなければ先頭トークン、
 * 空文字・空白のみなら "unknown-command" を返す）。
 *
 * 【補足】呼び出し元: packages/core/src/telemetry/qwen-logger/qwen-logger.ts の
 * logHookCallEvent() が、外部送信する前のフック名をこの関数で匿名化する。
 * 【補足】"KEY=secret cmd" のように環境変数代入が先頭にある場合、先頭トークン
 * "KEY=secret" がそのまま返る実装になっている点に注意（コメントの「環境変数を除去」は
 * 引数側に現れるものを指すと読むのが妥当）【推測】。
 *
 * @param hookName Full command string. （コマンド文字列全体）
 * @returns Sanitized command name. （匿名化済みのコマンド名）
 */
export function sanitizeHookName(hookName: string): string {
  // Handle empty or whitespace-only strings
  // 空文字列・空白のみの文字列を処理する
  if (!hookName || !hookName.trim()) {
    return 'unknown-command';
  }

  // Split by spaces to get command parts
  // 空白で分割してコマンドの各部分を得る
  const parts = hookName.trim().split(/\s+/);
  if (parts.length === 0) {
    return 'unknown-command';
  }

  // Get the first part (the command)
  // 先頭の要素（コマンド本体）を取り出す
  const command = parts[0];
  if (!command) {
    return 'unknown-command';
  }

  // If it's a path, extract just the basename
  // パスであればベース名（ファイル名部分）だけを取り出す。'/' と '\\'（Windows）両方に対応
  if (command.includes('/') || command.includes('\\')) {
    const pathParts = command.split(/[/\\]/);
    const basename = pathParts[pathParts.length - 1];
    return basename || 'unknown-command';
  }

  return command;
}
