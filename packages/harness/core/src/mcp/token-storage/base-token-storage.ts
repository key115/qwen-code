/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TokenStorage インターフェースを実装する抽象基底クラス。
// 具象クラス（keychain-token-storage.ts の KeychainTokenStorage、hybrid-token-storage.ts の
// HybridTokenStorage）に共通する検証・有効期限判定・保存用アカウント名の生成をまとめている。
// Java の abstract class とほぼ同じ考え方で、abstract メソッドは子クラスが必ず実装する。
import type { TokenStorage, OAuthCredentials } from './types.js';

// 【補足】serviceName は OS キーチェーン上の「サービス名」（アプリの識別子）。
// 実際のエントリは「サービス名 + アカウント名」の組で保存され、アカウント名は accountNameFor() で作る。
export abstract class BaseTokenStorage implements TokenStorage {
  protected readonly serviceName: string;

  constructor(serviceName: string) {
    this.serviceName = serviceName;
  }

  abstract getCredentials(serverName: string): Promise<OAuthCredentials | null>;
  abstract setCredentials(
    credentials: OAuthCredentials,
    beforeWrite?: () => void,
  ): Promise<void>;
  abstract deleteCredentials(serverName: string): Promise<void>;
  abstract listServers(): Promise<string[]>;
  abstract getAllCredentials(): Promise<Map<string, OAuthCredentials>>;
  abstract clearAll(): Promise<void>;

  // 【補足】保存前の必須項目チェック。不足があれば例外を投げ、不完全な認証情報が保存されるのを防ぐ。
  // KeychainTokenStorage.setCredentials() から呼ばれる。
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

  // 【補足】トークンが（ほぼ）期限切れかを判定する。expiresAt が無いトークンは「期限なし」とみなす。
  protected isTokenExpired(credentials: OAuthCredentials): boolean {
    if (!credentials.token.expiresAt) {
      return false;
    }
    // 【補足】5 分の余裕（buffer）を持たせ、期限の直前でも「切れている」と判定する。
    // 送信中に期限が切れてリクエストが 401 になるのを避けるための一般的な工夫。
    const bufferMs = 5 * 60 * 1000;
    return Date.now() > credentials.token.expiresAt - bufferMs;
  }

  // 【補足】英数字・`-`・`_`・`.` 以外を `_` に置き換える。旧バージョンが使っていた「情報が欠落する」変換で、
  // 現在は legacyAccountNameFor() 経由で移行用の読み取りにだけ使われる。
  protected sanitizeServerName(serverName: string): string {
    return serverName.replace(/[^a-zA-Z0-9-_.]/g, '_');
  }

  /**
   * Lossless storage account name for a credential identity.
   *
   * `sanitizeServerName` maps every unsafe character to `_`, so two different
   * names (e.g. two Chinese names) collapse onto one account and overwrite or
   * revoke each other. Names made only of safe characters keep their spelling
   * for backwards compatibility; every other name is encoded as `~` followed
   * by URL-safe base64, a range raw safe names can never occupy.
   *
   * 日本語
   * 認証情報の識別子から、情報を失わない（lossless）保存用アカウント名を作る。
   *
   * `sanitizeServerName` は安全でない文字をすべて `_` に変えるため、異なる 2 つの名前
   * （例: 2 つの中国語の名前）が同じアカウントに潰れてしまい、互いに上書きしたり失効させたりする。
   * 安全な文字だけでできた名前は後方互換性のため綴りをそのまま使い、それ以外の名前は
   * `~` に続けて URL セーフな base64 で符号化する。`~` は安全な文字に含まれないため、
   * 生の安全な名前とは決して衝突しない。
   * 【補足】例: "my-server" → "my-server"（そのまま）、"服务器" → "~5pyN5Yqh5Zmo"（base64url 符号化）。
   */
  protected accountNameFor(serverName: string): string {
    if (/^[a-zA-Z0-9-_.]+$/.test(serverName)) return serverName;
    return `~${Buffer.from(serverName, 'utf8').toString('base64url')}`;
  }

  /** The lossy account name older versions wrote; read for migration only. （旧バージョンが書き込んでいた、情報が欠落する（lossy）アカウント名。移行のための読み取りにのみ使う） */
  protected legacyAccountNameFor(serverName: string): string {
    return this.sanitizeServerName(serverName);
  }
}
