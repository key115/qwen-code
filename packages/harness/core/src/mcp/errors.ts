/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorMessage } from '../utils/errors.js';
import { SdkErrorCode } from '@modelcontextprotocol/client';
import { ToolErrorType } from '../tools/tool-error.js';
import type { ToolResult } from '../tools/tools.js';
import {
  formatErrorDiagnostic,
  getErrorDiagnostic,
} from '../utils/error-fields.js';

// 【補足】このファイルの役割: MCP 関連のエラーを、ユーザー/LLM 向けのメッセージやツール結果
// （ToolResult）に変換するユーティリティ。主な呼び出し元は tools/mcp-lazy/mcp-call-tool.ts
// （ツール実行失敗時の結果生成）、connector/httpAuthentication.ts、sessionMcpManager/sessionMcpManager.ts。

// 【補足】エラーを表示用の文字列にする。原因（cause）の名前・メッセージ・コードが取れる場合は
// それを含む詳しい診断文字列を返し、取れなければ通常のエラーメッセージを返す。
// ネットワークエラーでは「fetch failed」のような外側のメッセージだけでは原因が分からないため。
export function getMcpErrorMessage(error: unknown): string {
  const diagnostic = getErrorDiagnostic(error);
  if (
    diagnostic?.errorCauseName ||
    diagnostic?.errorCauseMessage ||
    diagnostic?.errorCauseCode
  ) {
    return formatErrorDiagnostic(diagnostic);
  }
  return getErrorMessage(error);
}

// 【補足】エラー（およびその cause の連鎖）のどこかにタイムアウトを示す name/code があるか判定する。
// 文字列マッチではなく構造化されたフィールド（name, code）で判定するのが「Structured」の意味。
// `seen` は cause が循環参照している場合に無限ループしないための訪問済みセット。
// 対象: AbortSignal.timeout() の TimeoutError、MCP SDK のリクエストタイムアウト、OS の ETIMEDOUT、
// undici（Node.js の fetch 実装）の接続/ヘッダー/ボディ各タイムアウトなど。
export function isStructuredTimeoutError(error: unknown): boolean {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    const record = error as { name?: unknown; code?: unknown; cause?: unknown };
    if (
      record.name === 'TimeoutError' ||
      record.code === SdkErrorCode.RequestTimeout ||
      record.code === 'ETIMEDOUT' ||
      record.code === 'UND_ERR_CONNECT_TIMEOUT' ||
      record.code === 'UND_ERR_HEADERS_TIMEOUT' ||
      record.code === 'UND_ERR_BODY_TIMEOUT' ||
      record.code === 'ERR_MCP_REQUEST_TIMEOUT'
    )
      return true;
    error = record.cause;
  }
  return false;
}

/** Execution failures are not server-returned MCP business results. */
// （実行時の失敗は、サーバーが返した MCP の業務上の結果（isError 付きのツール結果）とは区別する）
// 【補足】接続断やタイムアウトなどでツール呼び出し自体が失敗したときの ToolResult を作る。
// data.mcp_server_responded: false で「サーバーは応答していない」ことを示し、
// mcp_operation_outcome でタイムアウトか通信エラーかを区別する（テレメトリや後続処理が参照する）。
export function createMcpToolErrorResult(error: unknown): ToolResult {
  const message = getMcpErrorMessage(error);
  const diagnostic = getErrorDiagnostic(error);
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message, type: ToolErrorType.MCP_TOOL_ERROR },
    data: {
      mcp_operation_outcome: isStructuredTimeoutError(error)
        ? 'timeout'
        : 'transport_error',
      mcp_server_responded: false,
      ...(diagnostic ? { mcp_error: diagnostic } : {}),
    },
  };
}
