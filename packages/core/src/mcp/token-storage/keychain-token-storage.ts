/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import { BaseTokenStorage } from './base-token-storage.js';
import type { OAuthCredentials } from './types.js';
import { createDebugLogger } from '../../utils/debugLogger.js';

// 【補足】このファイルの役割: npm パッケージ keytar（ネイティブモジュール）経由で OS のキーチェーン
// （macOS Keychain / Windows 資格情報マネージャー / Linux libsecret）に OAuth トークンとシークレットを保存するバックエンド。
// hybrid-token-storage.ts の initializeStorage() から動的 import され、isAvailable() が true の場合に採用される。
// extensionSettings.ts / extension-git-credentials.ts から直接生成される経路もある。
// 保存形式: service=serviceName, account=サーバー名（サニタイズ済み）または "__secret__<key>", password=JSON/値。

const debugLogger = createDebugLogger('MCP_KEYCHAIN');

// 【補足】keytar の型定義に依存しないよう、使うメソッドだけを自前のインターフェースで宣言している。
interface Keytar {
  getPassword(service: string, account: string): Promise<string | null>;
  setPassword(
    service: string,
    account: string,
    password: string,
  ): Promise<void>;
  deletePassword(service: string, account: string): Promise<boolean>;
  findCredentials(
    service: string,
  ): Promise<Array<{ account: string; password: string }>>;
}

// 【補足】account 名の接頭辞。動作確認用の一時エントリと汎用シークレットを、
// OAuth トークン（サーバー名がそのまま account）と区別して一覧から除外するために使う。
const KEYCHAIN_TEST_PREFIX = '__keychain_test__';
const SECRET_PREFIX = '__secret__';

export class KeychainTokenStorage extends BaseTokenStorage {
  private keychainAvailable: boolean | null = null;
  private keytarModule: Keytar | null = null;
  private keytarLoadAttempted = false;

  async getKeytar(): Promise<Keytar | null> {
    // If we've already tried loading (successfully or not), return the result
    //
    // 日本語
    // 読み込みをすでに試していれば、成功か失敗かにかかわらず、その結果を返します。
    if (this.keytarLoadAttempted) {
      return this.keytarModule;
    }

    this.keytarLoadAttempted = true;

    try {
      // Try to import keytar without any timeout - let the OS handle it
      //
      // 日本語
      // タイムアウトを自分で設定せず keytar のインポートを試み、OS に処理を任せます。
      // 【補足】モジュール名を変数に入れて動的 import することで、バンドラー（esbuild）が
      // keytar を静的に解決・同梱しようとするのを避けている【推測】。未インストールでも catch で吸収される。
      const moduleName = 'keytar';
      const module = await import(moduleName);
      this.keytarModule = module.default || module;
    } catch (error) {
      debugLogger.error(`Failed to load keytar module: ${error}`);
    }
    return this.keytarModule;
  }

  async getCredentials(serverName: string): Promise<OAuthCredentials | null> {
    if (!(await this.checkKeychainAvailability())) {
      throw new Error('Keychain is not available');
    }

    const keytar = await this.getKeytar();
    if (!keytar) {
      throw new Error('Keytar module not available');
    }

    try {
      const sanitizedName = this.sanitizeServerName(serverName);
      const data = await keytar.getPassword(this.serviceName, sanitizedName);

      if (!data) {
        return null;
      }

      const credentials = JSON.parse(data) as OAuthCredentials;

      // 【補足】期限切れ（5 分前バッファ込み）なら null。JSON 破損は下の catch で SyntaxError として扱う。
      if (this.isTokenExpired(credentials)) {
        return null;
      }

      return credentials;
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(`Failed to parse stored credentials for ${serverName}`);
      }
      throw error;
    }
  }

  async setCredentials(credentials: OAuthCredentials): Promise<void> {
    if (!(await this.checkKeychainAvailability())) {
      throw new Error('Keychain is not available');
    }

    const keytar = await this.getKeytar();
    if (!keytar) {
      throw new Error('Keytar module not available');
    }

    this.validateCredentials(credentials);

    const sanitizedName = this.sanitizeServerName(credentials.serverName);
    const updatedCredentials: OAuthCredentials = {
      ...credentials,
      updatedAt: Date.now(),
    };

    const data = JSON.stringify(updatedCredentials);
    await keytar.setPassword(this.serviceName, sanitizedName, data);
  }

  async deleteCredentials(serverName: string): Promise<void> {
    if (!(await this.checkKeychainAvailability())) {
      throw new Error('Keychain is not available');
    }

    const keytar = await this.getKeytar();
    if (!keytar) {
      throw new Error('Keytar module not available');
    }

    const sanitizedName = this.sanitizeServerName(serverName);
    const deleted = await keytar.deletePassword(
      this.serviceName,
      sanitizedName,
    );

    if (!deleted) {
      throw new Error(`No credentials found for ${serverName}`);
    }
  }

  async listServers(): Promise<string[]> {
    if (!(await this.checkKeychainAvailability())) {
      throw new Error('Keychain is not available');
    }

    const keytar = await this.getKeytar();
    if (!keytar) {
      throw new Error('Keytar module not available');
    }

    try {
      const credentials = await keytar.findCredentials(this.serviceName);
      return credentials
        .filter((cred) => !cred.account.startsWith(KEYCHAIN_TEST_PREFIX))
        .filter((cred) => !cred.account.startsWith(SECRET_PREFIX))
        .map((cred: { account: string }) => cred.account);
    } catch (error) {
      debugLogger.error(`Failed to list servers from keychain: ${error}`);
      return [];
    }
  }

  async getAllCredentials(): Promise<Map<string, OAuthCredentials>> {
    if (!(await this.checkKeychainAvailability())) {
      throw new Error('Keychain is not available');
    }

    const keytar = await this.getKeytar();
    if (!keytar) {
      throw new Error('Keytar module not available');
    }

    const result = new Map<string, OAuthCredentials>();
    try {
      const credentials = (await keytar.findCredentials(this.serviceName))
        .filter((c) => !c.account.startsWith(KEYCHAIN_TEST_PREFIX))
        .filter((c) => !c.account.startsWith(SECRET_PREFIX));

      for (const cred of credentials) {
        try {
          const data = JSON.parse(cred.password) as OAuthCredentials;
          if (!this.isTokenExpired(data)) {
            result.set(cred.account, data);
          }
        } catch (error) {
          debugLogger.error(
            `Failed to parse credentials for ${cred.account}: ${error}`,
          );
        }
      }
    } catch (error) {
      debugLogger.error(
        `Failed to get all credentials from keychain: ${error}`,
      );
    }

    return result;
  }

  // 【補足】serviceName 配下の全 account を削除する。listServers() と違い接頭辞で除外しないため、
  // "__secret__" で始まるシークレットも消える。個別の削除失敗は集約して最後にまとめて例外にする。
  // keytarModule が未ロードなら（checkKeychainAvailability 済みなので通常はロード済み）何も削除しない。
  async clearAll(): Promise<void> {
    if (!(await this.checkKeychainAvailability())) {
      throw new Error('Keychain is not available');
    }

    const servers = this.keytarModule
      ? await this.keytarModule
          .findCredentials(this.serviceName)
          .then((creds) => creds.map((c) => c.account))
          .catch((error: Error) => {
            throw new Error(
              `Failed to list servers for clearing: ${error.message}`,
            );
          })
      : [];
    const errors: Error[] = [];

    for (const server of servers) {
      try {
        await this.deleteCredentials(server);
      } catch (error) {
        errors.push(error as Error);
      }
    }

    if (errors.length > 0) {
      throw new Error(
        `Failed to clear some credentials: ${errors.map((e) => e.message).join(', ')}`,
      );
    }
  }

  // Checks whether or not a set-get-delete cycle with the keychain works.
  // Returns false if any operation fails.
  //
  // 日本語
  // キーチェーンで設定、取得、削除の一連の操作が機能するか確認します。
  // いずれかの操作が失敗した場合は false を返します。
  async checkKeychainAvailability(): Promise<boolean> {
    // 【補足】結果はインスタンス内にキャッシュし、2 回目以降は実際のキーチェーン操作を行わない。
    if (this.keychainAvailable !== null) {
      return this.keychainAvailable;
    }

    try {
      const keytar = await this.getKeytar();
      if (!keytar) {
        this.keychainAvailable = false;
        return false;
      }

      const testAccount = `${KEYCHAIN_TEST_PREFIX}${crypto.randomBytes(8).toString('hex')}`;
      const testPassword = 'test';

      await keytar.setPassword(this.serviceName, testAccount, testPassword);
      const retrieved = await keytar.getPassword(this.serviceName, testAccount);
      const deleted = await keytar.deletePassword(
        this.serviceName,
        testAccount,
      );

      const success = deleted && retrieved === testPassword;
      this.keychainAvailable = success;
      return success;
    } catch (_error) {
      this.keychainAvailable = false;
      return false;
    }
  }

  async isAvailable(): Promise<boolean> {
    return this.checkKeychainAvailability();
  }

  async setSecret(key: string, value: string): Promise<void> {
    if (!(await this.checkKeychainAvailability())) {
      throw new Error('Keychain is not available');
    }
    const keytar = await this.getKeytar();
    if (!keytar) {
      throw new Error('Keytar module not available');
    }
    await keytar.setPassword(this.serviceName, `${SECRET_PREFIX}${key}`, value);
  }

  async getSecret(key: string): Promise<string | null> {
    if (!(await this.checkKeychainAvailability())) {
      throw new Error('Keychain is not available');
    }
    const keytar = await this.getKeytar();
    if (!keytar) {
      throw new Error('Keytar module not available');
    }
    return keytar.getPassword(this.serviceName, `${SECRET_PREFIX}${key}`);
  }

  async deleteSecret(key: string): Promise<void> {
    if (!(await this.checkKeychainAvailability())) {
      throw new Error('Keychain is not available');
    }
    const keytar = await this.getKeytar();
    if (!keytar) {
      throw new Error('Keytar module not available');
    }
    const deleted = await keytar.deletePassword(
      this.serviceName,
      `${SECRET_PREFIX}${key}`,
    );
    if (!deleted) {
      throw new Error(`No secret found for key: ${key}`);
    }
  }

  async listSecrets(): Promise<string[]> {
    if (!(await this.checkKeychainAvailability())) {
      throw new Error('Keychain is not available');
    }
    const keytar = await this.getKeytar();
    if (!keytar) {
      throw new Error('Keytar module not available');
    }
    try {
      const credentials = await keytar.findCredentials(this.serviceName);
      return credentials
        .filter((cred) => cred.account.startsWith(SECRET_PREFIX))
        .map((cred) => cred.account.substring(SECRET_PREFIX.length));
    } catch (error) {
      debugLogger.error(`Failed to list secrets from keychain: ${error}`);
      return [];
    }
  }
}
