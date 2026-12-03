/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol: エディターと AI エージェント間の JSON-RPC
// ベースの通信プロトコル）関連の定数を、拡張機能内の各所が 1 か所から import できるようにまとめる。
// 大半は公式 SDK（@agentclientprotocol/sdk）からの再エクスポート。
// 利用例: services/acpConnection.ts、ide-server.ts、utils/authErrors.ts。
export {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';

export { RequestError } from '@agentclientprotocol/sdk';

// Local extension: authenticate/update is not part of the ACP spec.
// It is routed as an extension notification by our CLI.
// 独自拡張: authenticate/update は ACP 仕様には含まれない。
// 当社の CLI が拡張通知（extension notification）としてやり取りしている。
export const EXT_CLIENT_METHODS = {
  authenticate_update: 'authenticate/update',
} as const;

// Re-export error codes in the shape that existing consumers expect.
// The numeric values match the SDK's ErrorCode type.
// 既存の利用側が期待する形でエラーコードを再エクスポートする。
// 数値は SDK の ErrorCode 型と一致している。
// 【補足】-32700〜-32603 は JSON-RPC 2.0 標準のエラーコード。-32000 番台は実装側が自由に使える範囲で、
// ここでは「認証が必要」「リソースが見つからない」などに割り当てられている。
export const ACP_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  REQUEST_CANCELLED: -32800,
  AUTH_REQUIRED: -32000,
  RESOURCE_NOT_FOUND: -32002,
} as const;

// 【補足】`(typeof X)[keyof typeof X]` は「オブジェクト X の値の型」を取り出す書き方。
// 結果は -32700 | -32600 | ... の数値リテラルのユニオン型になる。
export type AcpErrorCode =
  (typeof ACP_ERROR_CODES)[keyof typeof ACP_ERROR_CODES];
