/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - CLI（ACP エージェント）から返ってきたエラーが「認証が必要（AUTH_REQUIRED, JSON-RPC コード -32000）」
//   かどうかを判定する。true なら呼び出し側はログイン / API キー設定の UI を表示する。
// - 呼び出し元: packages/vscode-ide-companion/src/services/qwenAgentManager.ts、qwenConnectionHandler.ts、
//   webview/providers/WebViewProvider.ts（セッション作成やプロンプト送信の失敗時）。
// - エラーの形は経路によりまちまち（数値、文字列、{ code }、{ error: {...} }、"... (code: -32000)" という
//   メッセージ文字列など）なので、あらゆる形からコードを掘り出す。
import { ACP_ERROR_CODES } from '../constants/acpSchema.js';

// 【補足】メッセージ中の "(code: -32000)" のような部分からコード番号を取り出す正規表現。
const CODE_PATTERN = /\(\s*code:\s*(-?\d+)\s*\)/i;

const toNumericCode = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      return Number.parseInt(trimmed, 10);
    }
  }
  return null;
};

// 【補足】任意の値からエラーコードを再帰的に探す。探す順番:
// 1. 値そのものが数値（または数字だけの文字列）
// 2. 文字列なら "(code: N)" パターン
// 3. オブジェクトなら code → error（ネストしたエラー。再帰）→ message（再帰）
const extractCodeFromUnknown = (value: unknown): number | null => {
  if (!value) {
    return null;
  }

  const directCode = toNumericCode(value);
  if (directCode !== null) {
    return directCode;
  }

  if (typeof value === 'string') {
    const match = value.match(CODE_PATTERN);
    return match?.[1] ? Number.parseInt(match[1], 10) : null;
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const topLevelCode = toNumericCode(record['code']);
    if (topLevelCode !== null) {
      return topLevelCode;
    }

    const nestedCode = extractCodeFromUnknown(record['error']);
    if (nestedCode !== null) {
      return nestedCode;
    }

    const messageCode = extractCodeFromUnknown(record['message']);
    if (messageCode !== null) {
      return messageCode;
    }
  }

  return null;
};

/**
 * Determines if the given error is authentication-related
 *
 * 日本語
 * 与えられたエラーが認証関連（認証が必要）かどうかを判定する。
 */
export const isAuthenticationRequiredError = (error: unknown): boolean => {
  // Null check to avoid unnecessary processing
  // 無駄な処理を避けるための null チェック
  if (!error) {
    return false;
  }

  const code = extractCodeFromUnknown(error);
  return code === ACP_ERROR_CODES.AUTH_REQUIRED;
};
