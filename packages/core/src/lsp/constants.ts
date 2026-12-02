/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LspCodeActionKind, LspDiagnosticSeverity } from './types.js';

// ============================================================================
// Timeout Constants
// ============================================================================
//
// 日本語
// タイムアウトの定数

/** Default timeout for LSP server startup in milliseconds （LSP サーバーの起動時の既定タイムアウト（ミリ秒）） */
export const DEFAULT_LSP_STARTUP_TIMEOUT_MS = 10000;

/** Default timeout for graceful LSP server shutdown in milliseconds （LSP サーバーの正常なシャットダウンの既定タイムアウト（ミリ秒）） */
export const DEFAULT_LSP_SHUTDOWN_TIMEOUT_MS = 5000;

/** Default timeout for LSP requests in milliseconds （LSP リクエストの既定タイムアウト（ミリ秒）） */
export const DEFAULT_LSP_REQUEST_TIMEOUT_MS = 15000;

/** Default delay for TypeScript server warm-up in milliseconds （TypeScript サーバーの準備を待つ既定の時間（ミリ秒）） */
export const DEFAULT_LSP_WARMUP_DELAY_MS = 150;

/** Default delay after opening a document to allow the LSP server to process it （文書を開いた後、LSP サーバーが処理するために待つ既定時間） */
export const DEFAULT_LSP_DOCUMENT_OPEN_DELAY_MS = 200;

/** Default timeout for command existence check in milliseconds （コマンドの存在確認の既定タイムアウト（ミリ秒）） */
export const DEFAULT_LSP_COMMAND_CHECK_TIMEOUT_MS = 2000;

/** Default delay for workspace symbol warmup after opening a file, in milliseconds （ファイルを開いた後、ワークスペースのシンボルの準備に待つ既定時間（ミリ秒）） */
export const DEFAULT_LSP_WORKSPACE_SYMBOL_WARMUP_DELAY_MS = 1500;

/**
 * Default delay before retrying a document-level operation (definitions,
 * references, hover, documentSymbols, etc.) when the first attempt returns
 * empty results right after we sent textDocument/didOpen.
 *
 * Slow servers like jdtls (Java) and clangd (C++) need significantly more
 * time than the initial 200ms didOpen delay to build their AST / index.
 *
 * 日本語
 * textDocument/didOpen を送った直後の初回試行で空の結果が返った場合に、定義、参照、ホバー、documentSymbols などの文書単位の処理を再試行するまでの既定の待ち時間です。
 * jdtls（Java）や clangd（C++）など時間のかかるサーバーは、AST やインデックスの構築に、didOpen 直後の200ミリ秒よりかなり長い時間を必要とします。
 */
export const DEFAULT_LSP_DOCUMENT_RETRY_DELAY_MS = 2000;

// ============================================================================
// Retry Constants
// ============================================================================
//
// 日本語
// 再試行の定数

/** Default maximum number of server restart attempts （サーバー再起動の最大試行回数の既定値） */
export const DEFAULT_LSP_MAX_RESTARTS = 3;

/** Default initial delay between socket connection retries in milliseconds （ソケット接続の再試行間隔の初期値（ミリ秒）） */
export const DEFAULT_LSP_SOCKET_RETRY_DELAY_MS = 250;

/** Default maximum delay between socket connection retries in milliseconds （ソケット接続の再試行間隔の上限の既定値（ミリ秒）） */
export const DEFAULT_LSP_SOCKET_MAX_RETRY_DELAY_MS = 1000;

// ============================================================================
// LSP Protocol Labels
// ============================================================================
//
// 日本語
// LSP プロトコルのラベル

/**
 * Symbol kind labels for converting numeric LSP SymbolKind to readable strings.
 * Based on the LSP specification:
 * https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#symbolKind
 *
 * 日本語
 * 数値の LSP SymbolKind を読みやすい文字列に変換するための、シンボルの種類のラベルです。上記の LSP 仕様に基づきます。
 */
export const SYMBOL_KIND_LABELS: Record<number, string> = {
  1: 'File',
  2: 'Module',
  3: 'Namespace',
  4: 'Package',
  5: 'Class',
  6: 'Method',
  7: 'Property',
  8: 'Field',
  9: 'Constructor',
  10: 'Enum',
  11: 'Interface',
  12: 'Function',
  13: 'Variable',
  14: 'Constant',
  15: 'String',
  16: 'Number',
  17: 'Boolean',
  18: 'Array',
  19: 'Object',
  20: 'Key',
  21: 'Null',
  22: 'EnumMember',
  23: 'Struct',
  24: 'Event',
  25: 'Operator',
  26: 'TypeParameter',
};

/**
 * Diagnostic severity labels for converting numeric LSP DiagnosticSeverity to readable strings.
 * Based on the LSP specification.
 *
 * 日本語
 * 数値の LSP DiagnosticSeverity を読みやすい文字列に変換するための、診断の重要度のラベルです。LSP の仕様に基づきます。
 */
export const DIAGNOSTIC_SEVERITY_LABELS: Record<number, LspDiagnosticSeverity> =
  {
    1: 'error',
    2: 'warning',
    3: 'information',
    4: 'hint',
  };

/**
 * Code action kind labels from LSP specification.
 *
 * 日本語
 * LSP の仕様に基づくコードアクションの種類のラベルです。
 */
export const CODE_ACTION_KIND_LABELS: Record<string, LspCodeActionKind> = {
  '': 'quickfix',
  quickfix: 'quickfix',
  refactor: 'refactor',
  'refactor.extract': 'refactor.extract',
  'refactor.inline': 'refactor.inline',
  'refactor.rewrite': 'refactor.rewrite',
  source: 'source',
  'source.organizeImports': 'source.organizeImports',
  'source.fixAll': 'source.fixAll',
};
