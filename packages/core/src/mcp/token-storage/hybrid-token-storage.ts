/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseTokenStorage } from './base-token-storage.js';
import { FileTokenStorage } from './file-token-storage.js';
import type { TokenStorage, SecretStorage, OAuthCredentials } from './types.js';
import { TokenStorageType } from './types.js';

// 【補足】このファイルの役割: OS キーチェーンが使えればキーチェーンへ、使えなければ暗号化ファイルへ
// 保存先を自動で切り替える「ハイブリッド」ストレージ。全メソッドは選ばれたバックエンドへ委譲するだけ。
// 主な呼び出し元: packages/core/src/mcp/oauth-token-storage.ts（MCP OAuth トークン）、
// packages/core/src/extension/extensionSettings.ts（拡張機能の機密設定）、
// packages/core/src/extension/extension-git-credentials.ts（Git 認証情報）。

// 【補足】この環境変数が 'true' ならキーチェーンを試さず、最初からファイル保存を使う。
const FORCE_FILE_STORAGE_ENV_VAR = 'QWEN_CODE_FORCE_FILE_STORAGE';

// 【補足】交差型（intersection type）`A & B` は「両方のインターフェースを満たす型」。
// Java で 2 つの interface を implements したクラス型に相当する。
type HybridBackend = TokenStorage & SecretStorage;

export class HybridTokenStorage
  extends BaseTokenStorage
  implements SecretStorage
{
  private storage: HybridBackend | null = null;
  private storageType: TokenStorageType | null = null;
  private storageInitPromise: Promise<HybridBackend> | null = null;

  constructor(serviceName: string) {
    super(serviceName);
  }

  // 【補足】バックエンド選択の手順:
  // 1. 強制フラグが無ければ keychain-token-storage.ts を動的 import（await import）し、isAvailable() を確認
  //    （ネイティブモジュールが無い環境でもモジュール読み込み時に落ちないよう遅延読み込みしている）。
  // 2. 利用可能ならキーチェーンを採用。例外・利用不可なら 3 へ。
  // 3. 暗号化ファイル（FileTokenStorage）を採用。
  private async initializeStorage(): Promise<HybridBackend> {
    const forceFileStorage = process.env[FORCE_FILE_STORAGE_ENV_VAR] === 'true';

    if (!forceFileStorage) {
      try {
        const { KeychainTokenStorage } = await import(
          './keychain-token-storage.js'
        );
        const keychainStorage = new KeychainTokenStorage(this.serviceName);

        const isAvailable = await keychainStorage.isAvailable();
        if (isAvailable) {
          this.storage = keychainStorage;
          this.storageType = TokenStorageType.KEYCHAIN;
          return this.storage;
        }
      } catch (_e) {
        // Fallback to file storage if keychain fails to initialize
        //
        // 日本語
        // キーチェーンの初期化に失敗したらファイルストレージにフォールバックします。
      }
    }

    this.storage = new FileTokenStorage(this.serviceName);
    this.storageType = TokenStorageType.ENCRYPTED_FILE;
    return this.storage;
  }

  private async getStorage(): Promise<HybridBackend> {
    if (this.storage !== null) {
      return this.storage;
    }

    // Use a single initialization promise to avoid race conditions
    //
    // 日本語
    // 競合を避けるため、初期化の Promise を1つだけ使います。
    if (!this.storageInitPromise) {
      this.storageInitPromise = this.initializeStorage();
    }

    // Wait for initialization to complete
    //
    // 日本語
    // 初期化の完了を待ちます。
    // 【補足】複数の呼び出しが同時に来ても同じ Promise を共有するので、初期化（キーチェーン確認）は 1 回だけ走る。
    return await this.storageInitPromise;
  }

  async getCredentials(serverName: string): Promise<OAuthCredentials | null> {
    const storage = await this.getStorage();
    return storage.getCredentials(serverName);
  }

  async setCredentials(credentials: OAuthCredentials): Promise<void> {
    const storage = await this.getStorage();
    await storage.setCredentials(credentials);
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

  async getStorageType(): Promise<TokenStorageType> {
    await this.getStorage();
    // 【補足】`!` は非 null アサーション（non-null assertion）。getStorage() 後は必ず設定済みであるとコンパイラに伝える。
    return this.storageType!;
  }

  // Secret API — delegates to whichever backend is active (keychain when
  // available, otherwise the encrypted file). This is what lets sensitive
  // extension settings degrade gracefully to file storage without a keychain.
  //
  // 日本語
  // シークレット API は稼働中のバックエンドに処理を委ねます。
  // キーチェーンを使用できる場合はそちらへ、使えない場合は暗号化ファイルへ委ねます。
  // これにより、キーチェーンがない環境でも、機密性のある拡張機能の設定をファイルへ保存できます。
  async isAvailable(): Promise<boolean> {
    const storage = await this.getStorage();
    return storage.isAvailable();
  }

  async setSecret(key: string, value: string): Promise<void> {
    const storage = await this.getStorage();
    await storage.setSecret(key, value);
  }

  async getSecret(key: string): Promise<string | null> {
    const storage = await this.getStorage();
    return storage.getSecret(key);
  }

  async deleteSecret(key: string): Promise<void> {
    const storage = await this.getStorage();
    await storage.deleteSecret(key);
  }

  async listSecrets(): Promise<string[]> {
    const storage = await this.getStorage();
    return storage.listSecrets();
  }
}
