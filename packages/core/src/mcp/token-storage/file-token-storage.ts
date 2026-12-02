/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { BaseTokenStorage } from './base-token-storage.js';
import type { OAuthCredentials, SecretStorage } from './types.js';
import { Storage } from '../../config/storage.js';
import { atomicWriteFile } from '../../utils/atomicFileWrite.js';

// 【補足】このファイルの役割: OAuth トークンとシークレットを AES-256-GCM で暗号化して
// グローバル設定ディレクトリ（Storage.getGlobalQwenDir()、通常 ~/.qwen）配下のファイルに保存するバックエンド。
// - mcp-oauth-tokens-v2.json: MCP サーバー名 → OAuthCredentials のマップ（serviceName では分けない）
// - extension-secrets-v1.json: serviceName → { key → value } の 2 段マップ
// キーチェーンが使えない環境で hybrid-token-storage.ts の initializeStorage() から選ばれる。
// extensionSettings.ts / extension-git-credentials.ts からも直接生成されることがある。
// 注意: 暗号鍵はホスト名と OS ユーザー名から導出するため、別マシンにファイルを移すと復号できない。

// Secrets are keyed by service name so a single encrypted file can hold secrets
// for many callers, mirroring how the keychain backend namespaces by service.
//
// 日本語
// シークレットをサービス名で識別するため、1つの暗号化ファイルに複数の呼び出し元の情報を保存できます。
// キーチェーンのバックエンドでも、サービスごとに名前空間を分けています。
type SecretFileContents = Record<string, Record<string, string>>;

export class FileTokenStorage
  extends BaseTokenStorage
  implements SecretStorage
{
  private readonly tokenFilePath: string;
  private readonly secretFilePath: string;
  private readonly encryptionKey: Buffer;
  private readonly hostname = os.hostname();
  private readonly legacyUsernames: string[];

  constructor(serviceName: string) {
    super(serviceName);
    const configDir = Storage.getGlobalQwenDir();
    this.tokenFilePath = path.join(configDir, 'mcp-oauth-tokens-v2.json');
    this.secretFilePath = path.join(configDir, 'extension-secrets-v1.json');
    // 【補足】暗号鍵の材料となる OS ユーザー名を取得する。Bun 実行時（Windows 以外）は
    // os.userInfo() ではなく `/usr/bin/id -un` を同期実行して取得し、空や改行・NUL を含む場合は例外にする。
    // 【推測】Bun の os.userInfo() が環境変数 USER に依存していた問題（下の legacyUsernames 参照）を避けるため。
    let username: string;
    if (process.versions['bun'] && process.platform !== 'win32') {
      username = execFileSync('/usr/bin/id', ['-un'], {
        encoding: 'utf8',
        timeout: 1000,
        maxBuffer: 4096,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).replace(/\n$/, '');
      if (!username || /[\0\r\n]/.test(username)) {
        throw new Error(
          'Could not resolve the OS username for encrypted storage',
        );
      }
    } else {
      username = os.userInfo().username;
    }
    this.encryptionKey = this.deriveEncryptionKey(username);
    // 【補足】旧バージョンで暗号化されたファイルを復号するための予備ユーザー名候補（USER 環境変数と "unknown"）。
    // 現在のユーザー名と同じものは除外する。Windows では不要なので空配列。
    this.legacyUsernames =
      process.platform === 'win32'
        ? []
        : [...new Set([process.env['USER'] ?? 'unknown', 'unknown'])].filter(
            (legacy) => legacy !== username,
          );
  }

  // 【補足】scrypt（鍵導出関数）で「ホスト名-ユーザー名-qwen-code」をソルトに 32 バイト（AES-256 用）の鍵を作る。
  private deriveEncryptionKey(username: string): Buffer {
    const salt = `${this.hostname}-${username}-qwen-code`;
    return crypto.scryptSync('qwen-code-oauth', salt, 32);
  }

  // 【補足】AES-256-GCM で暗号化し、"IV:認証タグ:暗号文"（いずれも hex）形式の文字列を返す。
  // GCM の認証タグにより改ざん・鍵違いは復号時に検出される。
  private encrypt(text: string): string {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.encryptionKey, iv);

    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag();

    return iv.toString('hex') + ':' + authTag.toString('hex') + ':' + encrypted;
  }

  // 【補足】encrypt() の逆処理。まず現在の鍵で復号し、失敗したら legacyUsernames 由来の鍵で順に再試行する。
  // すべて失敗した場合は最初のエラーを投げる（loadTokens() が "Token file corrupted" に変換する）。
  private decrypt(encryptedData: string): string {
    const parts = encryptedData.split(':');
    if (parts.length !== 3) {
      throw new Error('Invalid encrypted data format');
    }

    const iv = Buffer.from(parts[0], 'hex');
    const authTag = Buffer.from(parts[1], 'hex');
    const encrypted = parts[2];

    const authenticate = (key: Buffer): string => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      return decipher.update(encrypted, 'hex', 'utf8') + decipher.final('utf8');
    };
    try {
      return authenticate(this.encryptionKey);
    } catch (error) {
      // Older Bun versions used USER (or "unknown") instead of the OS username.
      //
      // 日本語
      // 古い Bun は OS のユーザー名の代わりに USER、または "unknown" を使っていました。
      for (const username of this.legacyUsernames) {
        try {
          return authenticate(this.deriveEncryptionKey(username));
        } catch {
          // Only authenticated plaintext is accepted; keep the original error.
          //
          // 日本語
          // 認証を確認できた平文だけを受け入れ、失敗時は元のエラーを保持します。
        }
      }
      throw error;
    }
  }

  private async ensureDirectoryExists(): Promise<void> {
    const dir = path.dirname(this.tokenFilePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  }

  // 【補足】トークンファイルを読み込み・復号して Map にする。
  // allowMissing=true（setCredentials 時）ならファイル無しを空 Map とし、false なら例外にする。
  // 復号失敗（形式不正・GCM 認証失敗）は "Token file corrupted" として呼び出し元へ伝える。
  private async loadTokens(
    allowMissing = false,
  ): Promise<Map<string, OAuthCredentials>> {
    try {
      const data = await fs.readFile(this.tokenFilePath, 'utf-8');
      const decrypted = this.decrypt(data);
      const tokens = JSON.parse(decrypted) as Record<string, OAuthCredentials>;
      return new Map(Object.entries(tokens));
    } catch (error: unknown) {
      const err = error as NodeJS.ErrnoException & { message?: string };
      if (err.code === 'ENOENT') {
        if (allowMissing) {
          return new Map();
        }
        throw new Error('Token file does not exist');
      }
      if (
        err.message?.includes('Invalid encrypted data format') ||
        err.message?.includes(
          'Unsupported state or unable to authenticate data',
        )
      ) {
        throw new Error('Token file corrupted');
      }
      throw error;
    }
  }

  private async saveTokens(
    tokens: Map<string, OAuthCredentials>,
  ): Promise<void> {
    await this.ensureDirectoryExists();

    const data = Object.fromEntries(tokens);
    const json = JSON.stringify(data, null, 2);
    const encrypted = this.encrypt(json);

    // 【補足】一時ファイル経由のアトミック書き込みで途中失敗時の破損を防ぐ。
    // 権限 0600（所有者のみ読み書き）を強制し、シンボリックリンクは辿らない（noFollow）ことで
    // リンクを使った別ファイルへの書き込み攻撃を防ぐ。
    await atomicWriteFile(this.tokenFilePath, encrypted, {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
  }

  async getCredentials(serverName: string): Promise<OAuthCredentials | null> {
    const tokens = await this.loadTokens();
    const credentials = tokens.get(serverName);

    if (!credentials) {
      return null;
    }

    // 【補足】期限切れ（5 分前バッファ込み）のトークンは保存されていても null を返す。
    if (this.isTokenExpired(credentials)) {
      return null;
    }

    return credentials;
  }

  async setCredentials(credentials: OAuthCredentials): Promise<void> {
    this.validateCredentials(credentials);

    const tokens = await this.loadTokens(true);
    const updatedCredentials: OAuthCredentials = {
      ...credentials,
      updatedAt: Date.now(),
    };

    tokens.set(credentials.serverName, updatedCredentials);
    await this.saveTokens(tokens);
  }

  async deleteCredentials(serverName: string): Promise<void> {
    const tokens = await this.loadTokens();

    if (!tokens.has(serverName)) {
      throw new Error(`No credentials found for ${serverName}`);
    }

    tokens.delete(serverName);

    // 【補足】最後の 1 件を消したらファイルごと削除する（既に無ければ無視）。
    if (tokens.size === 0) {
      try {
        await fs.unlink(this.tokenFilePath);
      } catch (error: unknown) {
        const err = error as NodeJS.ErrnoException;
        if (err.code !== 'ENOENT') {
          throw error;
        }
      }
    } else {
      await this.saveTokens(tokens);
    }
  }

  async listServers(): Promise<string[]> {
    const tokens = await this.loadTokens();
    return Array.from(tokens.keys());
  }

  async getAllCredentials(): Promise<Map<string, OAuthCredentials>> {
    const tokens = await this.loadTokens();
    const result = new Map<string, OAuthCredentials>();

    for (const [serverName, credentials] of tokens) {
      if (!this.isTokenExpired(credentials)) {
        result.set(serverName, credentials);
      }
    }

    return result;
  }

  async clearAll(): Promise<void> {
    try {
      await fs.unlink(this.tokenFilePath);
    } catch (error: unknown) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  private async loadSecrets(): Promise<SecretFileContents> {
    try {
      const data = await fs.readFile(this.secretFilePath, 'utf-8');
      return JSON.parse(this.decrypt(data)) as SecretFileContents;
    } catch (error: unknown) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ENOENT') {
        return {};
      }
      throw error;
    }
  }

  private async saveSecrets(secrets: SecretFileContents): Promise<void> {
    await this.ensureDirectoryExists();
    const encrypted = this.encrypt(JSON.stringify(secrets));
    await atomicWriteFile(this.secretFilePath, encrypted, {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
  }

  // The encrypted file is always usable, so the file backend is always available.
  //
  // 日本語
  // 暗号化ファイルは常に利用できるため、ファイルのバックエンドは常に利用可能です。
  async isAvailable(): Promise<boolean> {
    return true;
  }

  async setSecret(key: string, value: string): Promise<void> {
    const secrets = await this.loadSecrets();
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。サービス用のバケットが無ければ作ってから key を設定する。
    (secrets[this.serviceName] ??= {})[key] = value;
    await this.saveSecrets(secrets);
  }

  async getSecret(key: string): Promise<string | null> {
    const secrets = await this.loadSecrets();
    return secrets[this.serviceName]?.[key] ?? null;
  }

  // Idempotent: deleting a missing secret is a no-op (the keychain backend
  // throws, but extension-settings callers do not depend on that signal).
  //
  // 日本語
  // 冪等です。存在しないシークレットを削除しても何もしません。
  // キーチェーンは例外を出しますが、拡張機能の設定を扱う呼び出し元はその通知に依存しません。
  async deleteSecret(key: string): Promise<void> {
    const secrets = await this.loadSecrets();
    const bucket = secrets[this.serviceName];
    if (!bucket || !(key in bucket)) {
      return;
    }
    delete bucket[key];
    if (Object.keys(bucket).length === 0) {
      delete secrets[this.serviceName];
    }
    await this.saveSecrets(secrets);
  }

  async listSecrets(): Promise<string[]> {
    const secrets = await this.loadSecrets();
    return Object.keys(secrets[this.serviceName] ?? {});
  }
}
