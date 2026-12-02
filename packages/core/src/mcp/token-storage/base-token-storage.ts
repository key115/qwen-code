/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバーの OAuth 認証情報を保存するストレージ実装の共通基底クラス。
// 具体実装は file-token-storage.ts（暗号化ファイル）、keychain-token-storage.ts（OS キーチェーン）、
// それらを自動選択する hybrid-token-storage.ts。packages/core/src/mcp/oauth-token-storage.ts や
// packages/core/src/extension/extensionSettings.ts から（Hybrid 経由で）利用される。
// Java の abstract class と同様に、保存/取得の具体処理はサブクラスに任せ、検証・期限判定などの共通処理だけを持つ。

import type { TokenStorage, OAuthCredentials } from './types.js';

// 【補足】serviceName はキーチェーンのサービス名／ファイル内の名前空間として使われ、
// 用途（MCP OAuth、拡張機能設定、Git 認証情報など）ごとに保存領域を分ける。
export abstract class BaseTokenStorage implements TokenStorage {
  protected readonly serviceName: string;

  constructor(serviceName: string) {
    this.serviceName = serviceName;
  }

  abstract getCredentials(serverName: string): Promise<OAuthCredentials | null>;
  abstract setCredentials(credentials: OAuthCredentials): Promise<void>;
  abstract deleteCredentials(serverName: string): Promise<void>;
  abstract listServers(): Promise<string[]>;
  abstract getAllCredentials(): Promise<Map<string, OAuthCredentials>>;
  abstract clearAll(): Promise<void>;

  // 【補足】保存前に必須項目（サーバー名・トークン・アクセストークン・トークン種別）を検証し、
  // 欠けていれば例外を投げる。サブクラスの setCredentials() から呼ばれる。
  protected validateCredentials(credentials: OAuthCredentials): void {
    if (!credentials.serverName) {
      throw new Error('Server name is required');
    }
    if (!credentials.token) {
      throw new Error('Token is required');
    }
    if (!credentials.token.accessToken) {
      throw new Error('Access token is required');
    }
    if (!credentials.token.tokenType) {
      throw new Error('Token type is required');
    }
  }

  // 【補足】有効期限（expiresAt, エポックミリ秒）の 5 分前から「期限切れ」とみなす。
  // 通信中に失効するのを避けるための安全マージン（buffer）。expiresAt が無いトークンは無期限扱い。
  protected isTokenExpired(credentials: OAuthCredentials): boolean {
    if (!credentials.token.expiresAt) {
      return false;
    }
    const bufferMs = 5 * 60 * 1000;
    return Date.now() + bufferMs >= credentials.token.expiresAt;
  }

  // 【補足】英数字・ハイフン・アンダースコア・ドット以外を "_" に置換し、
  // キー名やファイル名として安全に使える文字列にする。
  protected sanitizeServerName(serverName: string): string {
    return serverName.replace(/[^a-zA-Z0-9-_.]/g, '_');
  }
}
