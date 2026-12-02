/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol）の JSON-RPC エラーコード定数を定義する。
// -32700〜-32603 は JSON-RPC 2.0 仕様の標準コード、-32000 / -32002 は ACP 側で使うサーバー定義コード。
// 主な利用箇所: packages/cli/src/acp-integration/acpAgent.ts。
// `as const` を付けることで各値がリテラル型（例: -32700）として扱われ、下の AcpErrorCode 型の導出に使える。
// Java の enum に近い役割だが、実体はただの読み取り専用オブジェクト。
export const ACP_ERROR_CODES = {
  // Parse error: invalid JSON received by server.
  // パースエラー: サーバーが不正な JSON を受信した。
  PARSE_ERROR: -32700,
  // Invalid request: JSON is not a valid Request object.
  // 不正なリクエスト: JSON が有効な Request オブジェクトではない。
  INVALID_REQUEST: -32600,
  // Method not found: method does not exist or is unavailable.
  // メソッドが見つからない: メソッドが存在しないか利用できない。
  METHOD_NOT_FOUND: -32601,
  // Invalid params: invalid method parameter(s).
  // パラメータ不正: メソッドのパラメータが不正。
  INVALID_PARAMS: -32602,
  // Internal error: implementation-defined server error.
  // 内部エラー: 実装依存のサーバーエラー。
  INTERNAL_ERROR: -32603,
  // Authentication required: must authenticate before operation.
  // 認証が必要: 操作の前に認証しなければならない。
  AUTH_REQUIRED: -32000,
  // Resource not found: e.g. missing file.
  // リソースが見つからない: 例えばファイルが存在しない。
  RESOURCE_NOT_FOUND: -32002,
} as const;

// 【補足】`(typeof X)[keyof typeof X]` は「オブジェクト X の全プロパティ値の型のユニオン」を取り出す
// TypeScript の定番パターン。結果は -32700 | -32600 | ... | -32002 というリテラル型のユニオンになる。
export type AcpErrorCode =
  (typeof ACP_ERROR_CODES)[keyof typeof ACP_ERROR_CODES];
