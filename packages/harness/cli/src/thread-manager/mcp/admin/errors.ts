/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンの MCP 管理機能（mcp/admin/ 配下。MCP サーバーの
// 一覧・追加・削除・認証などをホストから操作する API）で使うエラー型とエラーコードの定義。
// 利用先: 同ディレクトリの daemonMcpService.ts / queries.ts / writes.ts / authorization.ts など。

/** Stable error codes; the daemon passes `code` to the host as-is. */
// 固定のエラーコード。デーモンは `code` をホストにそのまま渡す。
export type DaemonMcpErrorCode =
  | 'BUSY'
  | 'IDENTITY_CHANGED'
  | 'UNSUPPORTED'
  | 'SETTINGS_UNREADABLE'
  | 'NOT_FOUND'
  | 'DISABLED'
  | 'NOT_CONNECTED'
  | 'DISCOVERY_FAILED'
  | 'TOOL_NOT_FOUND'
  | 'TOOL_NOT_ALLOWED'
  | 'NOT_WRITABLE'
  | 'MCP_UNAVAILABLE'
  | 'RELOAD_FAILED'
  | 'NOT_IN_PROGRESS'
  | 'AUTH_FAILED'
  | 'INVALID_CONFIG'
  | 'VERSION_CONFLICT'
  | 'ALREADY_EXISTS'
  | 'CONFIRM_REQUIRED'
  | 'CONFIRM_EXPIRED'
  | 'WRITE_FAILED';

// 【補足】code（機械判定用）、message（人向け）、details（追加情報）を持つ例外。
// constructor 引数の `readonly code` はパラメータプロパティで、フィールド宣言を兼ねる。
export class DaemonMcpError extends Error {
  constructor(
    readonly code: DaemonMcpErrorCode,
    message: string,
    /** Wire-shaped (snake_case), secret-free detail, e.g. per-item issues. */
    // 項目ごとの問題などを、秘密情報を含まない通信形式（スネークケース）で示す。
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DaemonMcpError';
  }
}
