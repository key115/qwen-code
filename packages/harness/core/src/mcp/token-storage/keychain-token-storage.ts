/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OS のキーチェーン（macOS Keychain / Windows 資格情報マネージャー /
// Linux Secret Service など）に OAuth 認証情報と任意の秘密値を保存する TokenStorage 実装。
// 実際のキーチェーン操作は packages/harness/core/src/services/keychainService.ts の KeychainService に任せ、
// キーチェーンが使えない環境では KeychainService 側で暗号化ファイルへ自動フォールバックする。
// 認証情報は JSON 文字列にして「サービス名 + アカウント名（accountNameFor() で生成）」の下に保存する。
// 旧バージョンの「情報が欠落するアカウント名」からの移行処理もここで行う。
// 利用元: hybrid-token-storage.ts の HybridTokenStorage。
import { BaseTokenStorage } from './base-token-storage.js';
import type { OAuthCredentials, SecretStorage } from './types.js';
import { coreEvents } from '../../utils/events.js';
import { KeychainService } from '../../services/keychainService.js';
import {
  KEYCHAIN_TEST_PREFIX,
  SECRET_PREFIX,
} from '../../services/keychainTypes.js';

export class KeychainTokenStorage
  extends BaseTokenStorage
  implements SecretStorage
{
  private readonly keychainService: KeychainService;

  constructor(serviceName: string) {
    super(serviceName);
    this.keychainService = new KeychainService(serviceName);
  }

  // 【補足】認証情報の読み取り。手順:
  //   1. 新しい lossless なアカウント名で探し、見つかればそれを返す
  //   2. 見つからなければ旧形式（lossy）のアカウント名で探す（両者が同じなら探す意味がないので null）
  //   3. 旧形式のデータが別のサーバーのもの（名前の衝突）なら渡さない
  //   4. 本人のものなら新アカウントへ移行してから返す
  async getCredentials(serverName: string): Promise<OAuthCredentials | null> {
    const account = this.accountNameFor(serverName);
    const data = await this.keychainService.getPassword(account);

    if (data) {
      // Expired credentials are returned like any others, as the plaintext
      // storage does: the refresh token may still be good, and whether to
      // refresh or sign in again is the caller's call.
      //
      // 日本語
      // 期限切れの認証情報も、平文の保存先と同じく他の認証情報と区別せずに返す。リフレッシュトークンは
      // まだ有効かもしれず、リフレッシュするか再ログインするかは呼び出し側が決めることだからだ。
      return this.parseCredentials(data, serverName);
    }

    const legacy = this.legacyAccountNameFor(serverName);
    if (legacy === account) {
      return null;
    }
    const legacyData = await this.keychainService.getPassword(legacy);
    if (!legacyData) {
      return null;
    }
    const parsed = this.parseCredentials(legacyData, serverName);
    // The lossy legacy account may also hold another identity whose name
    // collapsed onto the same key; never hand those credentials over.
    //
    // 日本語
    // 情報が欠落する旧形式のアカウントには、名前が同じキーに潰れた「別の識別子」の
    // 認証情報が入っている可能性もある。そうした認証情報は決して渡さない。
    if (parsed.serverName !== serverName) {
      return null;
    }
    await this.migrateLegacyAccount(account, legacy, legacyData);
    return parsed;
  }

  // 【補足】認証情報の書き込み。必須項目を検証し、updatedAt を現在時刻で上書きしてから JSON で保存する。
  // 書き込み先は常に新しい lossless なアカウント名（旧形式には書かない）。
  async setCredentials(
    credentials: OAuthCredentials,
    beforeWrite?: () => void,
  ): Promise<void> {
    this.validateCredentials(credentials);

    const updatedCredentials: OAuthCredentials = {
      ...credentials,
      updatedAt: Date.now(),
    };

    const data = JSON.stringify(updatedCredentials);
    await this.keychainService.setPassword(
      this.accountNameFor(credentials.serverName),
      data,
      ...(beforeWrite ? [beforeWrite] : []),
    );
  }

  // 【補足】新アカウント名のエントリを削除し、さらに旧形式のエントリが残っていれば、
  // それが同じ識別子のものである場合に限って削除する。
  /** Deleting credentials that are not there is not an error. （存在しない認証情報の削除はエラーにしない） */
  async deleteCredentials(serverName: string): Promise<void> {
    await this.keychainService.deletePassword(this.accountNameFor(serverName));

    const legacy = this.legacyAccountNameFor(serverName);
    if (legacy === this.accountNameFor(serverName)) {
      return;
    }
    const legacyData = await this.keychainService.getPassword(legacy);
    if (!legacyData) {
      return;
    }
    // Only a legacy copy of the same identity is ours to delete; a collided
    // name belongs to the other server.
    //
    // 日本語
    // 削除してよいのは「同じ識別子」の旧形式コピーだけ。名前が衝突したものは別のサーバーの所有物である。
    try {
      const parsed = JSON.parse(legacyData) as OAuthCredentials;
      if (parsed.serverName !== serverName) return;
    } catch {
      return;
    }
    await this.keychainService.deletePassword(legacy);
  }

  async listServers(): Promise<string[]> {
    return Array.from((await this.getAllCredentials()).keys());
  }

  // 【補足】キーチェーン内の全エントリから OAuth 認証情報を集めて serverName ごとの Map にする。
  // - テスト用（KEYCHAIN_TEST_PREFIX）と任意秘密値（SECRET_PREFIX）のエントリは除外する
  // - 移行途中などで同じ serverName のエントリが新旧 2 つある場合は updatedAt が新しい方を採用する
  // - 個々のパース失敗やキーチェーン全体の失敗は例外にせず coreEvents でエラー通知するだけ（取れた分を返す）
  async getAllCredentials(): Promise<Map<string, OAuthCredentials>> {
    const result = new Map<string, OAuthCredentials>();
    try {
      const credentials = (await this.keychainService.findCredentials()).filter(
        (c) =>
          !c.account.startsWith(KEYCHAIN_TEST_PREFIX) &&
          !c.account.startsWith(SECRET_PREFIX),
      );

      for (const cred of credentials) {
        try {
          const parsed = JSON.parse(cred.password) as OAuthCredentials;
          const key =
            typeof parsed.serverName === 'string' && parsed.serverName
              ? parsed.serverName
              : cred.account;
          const existing = result.get(key);
          if (!existing || parsed.updatedAt > existing.updatedAt) {
            result.set(key, parsed);
          }
        } catch (error) {
          coreEvents.emitFeedback(
            'error',
            `Failed to parse credentials for ${cred.account}`,
            error,
          );
        }
      }
    } catch (error) {
      coreEvents.emitFeedback(
        'error',
        'Failed to get all credentials from keychain',
        error,
      );
    }

    return result;
  }

  private parseCredentials(data: string, serverName: string): OAuthCredentials {
    try {
      return JSON.parse(data) as OAuthCredentials;
    } catch {
      throw new Error(`Failed to parse stored credentials for ${serverName}`);
    }
  }

  /** Move a verified legacy copy to the lossless account; read stays usable on failure. （検証済みの旧形式コピーを lossless なアカウントへ移す。失敗しても読み取り結果はそのまま使える） */
  private async migrateLegacyAccount(
    account: string,
    legacy: string,
    data: string,
  ): Promise<void> {
    try {
      await this.keychainService.setPassword(account, data);
      await this.keychainService.deletePassword(legacy);
    } catch {
      // The credential was still returned from the legacy account.
      //
      // 日本語
      // 認証情報は旧形式のアカウントから既に返せているので、移行の失敗は無視してよい。
    }
  }

  // 【補足】キーチェーン内の全エントリ（秘密値も含む）を削除する。1 件ずつ削除して失敗を集め、
  // 1 件でも失敗があればまとめて例外にする。
  // 【推測】cred.account（保存用アカウント名）を deleteCredentials() に渡しているため、
  // `~` で符号化された名前の場合は accountNameFor() でさらに符号化され、そのエントリは消えない可能性がある。
  async clearAll(): Promise<void> {
    try {
      const credentials = await this.keychainService.findCredentials();
      const errors: Error[] = [];

      for (const cred of credentials) {
        try {
          await this.deleteCredentials(cred.account);
        } catch (error) {
          errors.push(error as Error);
        }
      }

      if (errors.length > 0) {
        throw new Error(
          `Failed to clear some credentials: ${errors.map((e) => e.message).join(', ')}`,
        );
      }
    } catch (error) {
      coreEvents.emitFeedback(
        'error',
        'Failed to clear credentials from keychain',
        error,
      );
      throw error;
    }
  }

  async isAvailable(): Promise<boolean> {
    return this.keychainService.isAvailable();
  }

  async isUsingFileFallback(): Promise<boolean> {
    return this.keychainService.isUsingFileFallback();
  }

  // 【補足】ここから下は SecretStorage の実装。OAuth 以外の秘密値を SECRET_PREFIX 付きのアカウント名で保存する。
  // プレフィックスで区別しているので getAllCredentials()（OAuth 用）の結果には混ざらない。
  async setSecret(key: string, value: string): Promise<void> {
    await this.keychainService.setPassword(`${SECRET_PREFIX}${key}`, value);
  }

  async getSecret(key: string): Promise<string | null> {
    return this.keychainService.getPassword(`${SECRET_PREFIX}${key}`);
  }

  async deleteSecret(key: string): Promise<void> {
    const deleted = await this.keychainService.deletePassword(
      `${SECRET_PREFIX}${key}`,
    );
    if (!deleted) {
      throw new Error(`No secret found for key: ${key}`);
    }
  }

  async listSecrets(): Promise<string[]> {
    try {
      const credentials = await this.keychainService.findCredentials();
      return credentials
        .filter((cred) => cred.account.startsWith(SECRET_PREFIX))
        .map((cred) => cred.account.substring(SECRET_PREFIX.length));
    } catch (error) {
      coreEvents.emitFeedback(
        'error',
        'Failed to list secrets from keychain',
        error,
      );
      return [];
    }
  }
}
