/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー向け OAuth 認証情報の保存に関する型を定義する。
// - OAuthToken / OAuthCredentials: 保存されるデータの形（JSON にシリアライズして保存される）
// - TokenStorage: 認証情報の CRUD を行う保存先の共通インターフェース（Java の interface に相当）
// - SecretStorage: OAuth 以外の任意の秘密値（API キー等）を保存するためのインターフェース
// 実装は base-token-storage.ts / keychain-token-storage.ts / hybrid-token-storage.ts、
// 上位の利用者は packages/harness/core/src/mcp/oauth-token-storage.ts。
/**
 * Interface for OAuth tokens.
 *
 * 日本語
 * OAuth トークンを表すインターフェース。
 * 【補足】`refreshToken?: string` の `?` は「省略可能なプロパティ」を表し、値は string か undefined になる。
 * expiresAt はミリ秒単位のエポック時刻（Date.now() と比較される。base-token-storage.ts の isTokenExpired 参照）。
 */
export interface OAuthToken {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenType: string;
  scope?: string;
  /** Authorization-server issuer this token was issued by (SEP-2352). （このトークンを発行した認可サーバー（authorization server）の issuer。SEP-2352 による） */
  issuer?: string;
}

/**
 * Interface for stored OAuth credentials.
 *
 * 日本語
 * 保存される OAuth 認証情報（トークン本体＋付随情報）を表すインターフェース。
 * 【補足】serverName が保存キーの元になり、updatedAt（ミリ秒）は同じキーの重複エントリから
 * 最新のものを選ぶのに使われる（keychain-token-storage.ts の getAllCredentials 参照）。
 */
export interface OAuthCredentials {
  serverName: string;
  token: OAuthToken;
  clientId?: string;
  tokenUrl?: string;
  mcpServerUrl?: string;
  resource?: string;
  /** Authorization-server issuer the stored client/token belong to. （保存しているクライアント/トークンが属する認可サーバーの issuer） */
  issuer?: string;
  updatedAt: number;
}

// 【補足】認証情報の保存先の共通インターフェース。すべて非同期（Promise を返す）なのは、
// OS キーチェーンやファイルへのアクセスが I/O を伴うため。
// setCredentials の beforeWrite は「実際に書き込む直前」に呼ばれるコールバックで、
// 呼び出し側がロックを保持しているかの最終確認などに使う（KeychainService.setPassword 参照）。
export interface TokenStorage {
  getCredentials(serverName: string): Promise<OAuthCredentials | null>;
  setCredentials(
    credentials: OAuthCredentials,
    beforeWrite?: () => void,
  ): Promise<void>;
  deleteCredentials(serverName: string): Promise<void>;
  listServers(): Promise<string[]>;
  getAllCredentials(): Promise<Map<string, OAuthCredentials>>;
  clearAll(): Promise<void>;
}

// 【補足】OAuth 以外の任意の秘密値をキー/値で保存するためのインターフェース。
// KeychainTokenStorage が実装し、内部では SECRET_PREFIX 付きのアカウント名で保存する。
export interface SecretStorage {
  setSecret(key: string, value: string): Promise<void>;
  getSecret(key: string): Promise<string | null>;
  deleteSecret(key: string): Promise<void>;
  listSecrets(): Promise<string[]>;
}

// 【補足】実際に使われている保存方式の種類。HybridTokenStorage.getStorageType() が返す。
// KEYCHAIN = OS のキーチェーン、ENCRYPTED_FILE = キーチェーンが使えないときの暗号化ファイルへのフォールバック。
export enum TokenStorageType {
  KEYCHAIN = 'keychain',
  ENCRYPTED_FILE = 'encrypted_file',
}
