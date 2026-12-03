/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバーの OAuth トークン保存層（token-storage）の公開窓口（barrel）。
// 型定義・抽象基底クラス・ハイブリッド実装・キーチェーン実装をまとめて再エクスポートし、
// 既定のサービス名と「暗号化ファイル保存を強制する」環境変数名をブランド設定から定数として公開する。
// 主な利用者は packages/harness/core/src/mcp/oauth-token-storage.ts（MCPOAuthTokenStorage）。
// 【補足】`export * from` は Java にない構文で、指定モジュールの export をすべてそのまま再公開する。
export * from './types.js';
export * from './base-token-storage.js';
export * from './hybrid-token-storage.js';
export * from './keychain-token-storage.js';
import {
  BRAND_OAUTH_SERVICE,
  ENV_FORCE_ENCRYPTED_FILE_STORAGE,
} from '../../config/brand.js';

// 【補足】OS キーチェーン（keychain）に登録するときのサービス名の既定値。
// MCPOAuthTokenStorage のコンストラクタ既定引数として使われる。
export const DEFAULT_SERVICE_NAME = BRAND_OAUTH_SERVICE;
// 【補足】この環境変数が 'true' のとき、MCPOAuthTokenStorage はキーチェーンを使わず
// 暗号化ファイルへトークンを保存する（oauth-token-storage.ts の useEncryptedFile を参照）。
export const FORCE_ENCRYPTED_FILE_ENV_VAR = ENV_FORCE_ENCRYPTED_FILE_STORAGE;
