/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「キーチェーンが使えればキーチェーン、使えなければ暗号化ファイル」を
// 自動で選ぶ TokenStorage 実装（ハイブリッド）。実際の判定は KeychainService
// （packages/harness/core/src/services/keychainService.ts）が行い、ここは初回アクセス時に遅延初期化して
// 以後の全操作を選ばれた保存先へ委譲（delegate）するだけのラッパー。
// 主な利用者: packages/harness/core/src/mcp/oauth-token-storage.ts の MCPOAuthTokenStorage。
import { BaseTokenStorage } from './base-token-storage.js';
import { KeychainTokenStorage } from './keychain-token-storage.js';
import {
  TokenStorageType,
  type TokenStorage,
  type OAuthCredentials,
} from './types.js';

export class HybridTokenStorage extends BaseTokenStorage {
  private storage: TokenStorage | null = null;
  private storageType: TokenStorageType | null = null;
  private storageInitPromise: Promise<TokenStorage> | null = null;

  constructor(serviceName: string) {
    super(serviceName);
  }

  // 【補足】保存先の初期化。現状は常に KeychainTokenStorage を使い、その内部でファイルフォールバックに
  // なっているかを問い合わせて storageType を記録するだけ（getStorageType() で参照される）。
  private async initializeStorage(): Promise<TokenStorage> {
    const keychainStorage = new KeychainTokenStorage(this.serviceName);
    this.storage = keychainStorage;

    const isUsingFileFallback = await keychainStorage.isUsingFileFallback();

    this.storageType = isUsingFileFallback
      ? TokenStorageType.ENCRYPTED_FILE
      : TokenStorageType.KEYCHAIN;

    return this.storage;
  }

  // 【補足】保存先を取得する。初回のみ initializeStorage() を走らせ、以後はキャッシュを返す。
  private async getStorage(): Promise<TokenStorage> {
    if (this.storage !== null) {
      return this.storage;
    }

    // Use a single initialization promise to avoid race conditions
    //
    // 日本語
    // 初期化用の Promise を 1 つだけ共有し、競合状態（race condition）を避ける。
    // 【補足】複数の非同期呼び出しが同時に来ても initializeStorage() が二重に走らないよう、
    // 最初の呼び出しで作った Promise を保持して全員がそれを await する（Java の double-checked locking に近い役割）。
    if (!this.storageInitPromise) {
      this.storageInitPromise = this.initializeStorage();
    }

    // Wait for initialization to complete
    // 初期化の完了を待つ
    return this.storageInitPromise;
  }

  async getCredentials(serverName: string): Promise<OAuthCredentials | null> {
    const storage = await this.getStorage();
    return storage.getCredentials(serverName);
  }

  async setCredentials(
    credentials: OAuthCredentials,
    beforeWrite?: () => void,
  ): Promise<void> {
    const storage = await this.getStorage();
    // 【補足】beforeWrite が渡されたときだけ引数に含める（スプレッド構文で可変長引数として渡している）。
    // undefined を明示的に渡すのと「引数なし」を区別したいための書き方と思われる【推測】。
    await storage.setCredentials(
      credentials,
      ...(beforeWrite ? [beforeWrite] : []),
    );
  }

  async deleteCredentials(serverName: string): Promise<void> {
    const storage = await this.getStorage();
    await storage.deleteCredentials(serverName);
  }

  async listServers(): Promise<string[]> {
    const storage = await this.getStorage();
    return storage.listServers();
  }

  async getAllCredentials(): Promise<Map<string, OAuthCredentials>> {
    const storage = await this.getStorage();
    return storage.getAllCredentials();
  }

  async clearAll(): Promise<void> {
    const storage = await this.getStorage();
    await storage.clearAll();
  }

  // 【補足】現在使われている保存方式を返す。getStorage() で初期化を済ませてから読むので、
  // `this.storageType!`（非 null アサーション `!`）は「ここでは必ず値がある」とコンパイラに伝えている。
  async getStorageType(): Promise<TokenStorageType> {
    await this.getStorage();
    return this.storageType!;
  }
}
