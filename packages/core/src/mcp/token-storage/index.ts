/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: token-storage ディレクトリの公開窓口（バレルファイル）。
// 型定義・各ストレージ実装を再エクスポートし、既定のサービス名と環境変数名の定数を定義する。
// keychain-token-storage.ts は再エクスポートしない（ネイティブモジュール依存のため、
// hybrid-token-storage.ts で動的 import している）。【推測】読み込み時の失敗を避ける意図。
// 主な利用者: packages/core/src/mcp/oauth-token-storage.ts。

export * from './types.js';
export * from './base-token-storage.js';
export * from './file-token-storage.js';
export * from './hybrid-token-storage.js';

// 【補足】MCP OAuth トークン保存用の既定サービス名（キーチェーンのサービス名などに使われる）。
export const DEFAULT_SERVICE_NAME = 'qwen-code-oauth';
// 【補足】この環境変数が 'true' なら、oauth-token-storage.ts はキーチェーンを使わず暗号化ファイル保存を強制する。
export const FORCE_ENCRYPTED_FILE_ENV_VAR =
  'QWEN_CODE_FORCE_ENCRYPTED_FILE_STORAGE';
