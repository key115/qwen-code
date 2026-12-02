/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { getErrorMessage } from '../utils/errors.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type {
  OAuthToken,
  OAuthCredentials,
  TokenStorage,
} from './token-storage/types.js';
import { HybridTokenStorage } from './token-storage/hybrid-token-storage.js';
import {
  DEFAULT_SERVICE_NAME,
  FORCE_ENCRYPTED_FILE_ENV_VAR,
} from './token-storage/index.js';

const debugLogger = createDebugLogger('MCP_OAUTH');

let didWarnPlaintextTokenStorage = false;

function warnPlaintextTokenStorage(tokenFile: string): void {
  if (didWarnPlaintextTokenStorage) {
    return;
  }
  didWarnPlaintextTokenStorage = true;
  const message =
    `MCP OAuth tokens are stored unencrypted at ${tokenFile}. ` +
    `Set ${FORCE_ENCRYPTED_FILE_ENV_VAR}=true to require encrypted file storage.`;
  debugLogger.warn(message);
  try {
    process.stderr.write(`Warning: ${message}\n`);
  } catch {
    // Stderr is best-effort; token persistence has already succeeded.
    //
    // 日本語
    // 標準エラー出力には可能な範囲で書き込みます。トークンの保存はすでに成功しています。
  }
}

/**
 * Class for managing MCP OAuth token storage and retrieval.
 *
 * 日本語
 * MCP の OAuth トークンの保存と取得を管理するクラスです。
 */
export class MCPOAuthTokenStorage implements TokenStorage {
  private readonly hybridTokenStorage = new HybridTokenStorage(
    DEFAULT_SERVICE_NAME,
  );
  private readonly useEncryptedFile =
    process.env[FORCE_ENCRYPTED_FILE_ENV_VAR] === 'true';

  /**
   * Get the path to the token storage file.
   *
   *
   * 日本語
   * トークン保存ファイルのパスを取得します。
   * @returns The full path to the token storage file
   *
   * トークン保存ファイルの完全なパス
   */
  private getTokenFilePath(): string {
    return Storage.getMcpOAuthTokensPath();
  }

  /**
   * Ensure the config directory exists.
   *
   * 日本語
   * 設定ディレクトリが存在するようにします。
   */
  private async ensureConfigDir(): Promise<void> {
    const configDir = path.dirname(this.getTokenFilePath());
    await fs.mkdir(configDir, { recursive: true });
  }

  /**
   * Load all stored MCP OAuth tokens.
   *
   *
   * 日本語
   * 保存された MCP の OAuth トークンをすべて読み込みます。
   * @returns A map of server names to credentials
   *
   * サーバー名と認証情報の対応表
   */
  async getAllCredentials(): Promise<Map<string, OAuthCredentials>> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.getAllCredentials();
    }
    const tokenMap = new Map<string, OAuthCredentials>();

    try {
      const tokenFile = this.getTokenFilePath();
      const data = await fs.readFile(tokenFile, 'utf-8');
      const tokens = JSON.parse(data) as OAuthCredentials[];

      for (const credential of tokens) {
        tokenMap.set(credential.serverName, credential);
      }
    } catch (error) {
      // File doesn't exist or is invalid, return empty map
      //
      // 日本語
      // ファイルが存在しないか有効でなければ、空のマップを返します。
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        debugLogger.error(
          `Failed to load MCP OAuth tokens: ${getErrorMessage(error)}`,
        );
      }
    }

    return tokenMap;
  }

  async listServers(): Promise<string[]> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.listServers();
    }
    const tokens = await this.getAllCredentials();
    return Array.from(tokens.keys());
  }

  async setCredentials(credentials: OAuthCredentials): Promise<void> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.setCredentials(credentials);
    }
    const tokens = await this.getAllCredentials();
    tokens.set(credentials.serverName, credentials);

    const tokenArray = Array.from(tokens.values());
    const tokenFile = this.getTokenFilePath();

    try {
      await atomicWriteFile(tokenFile, JSON.stringify(tokenArray, null, 2), {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });
      warnPlaintextTokenStorage(tokenFile);
    } catch (error) {
      debugLogger.error(
        `Failed to save MCP OAuth token: ${getErrorMessage(error)}`,
      );
      throw error;
    }
  }

  /**
   * Save a token for a specific MCP server.
   *
   *
   * 日本語
   * 指定した MCP サーバーのトークンを保存します。
   * @param serverName The name of the MCP server
   *
   * MCP サーバーの名前
   * @param token The OAuth token to save
   *
   * 保存する OAuth トークン
   * @param clientId Optional client ID used for this token
   *
   * このトークンに使ったクライアント ID（任意）
   * @param tokenUrl Optional token URL used for this token
   *
   * このトークンに使ったトークン URL（任意）
   * @param mcpServerUrl Optional MCP server URL
   *
   * MCP サーバーの URL（任意）
   */
  async saveToken(
    serverName: string,
    token: OAuthToken,
    clientId?: string,
    tokenUrl?: string,
    mcpServerUrl?: string,
  ): Promise<void> {
    await this.ensureConfigDir();

    const credential: OAuthCredentials = {
      serverName,
      token,
      clientId,
      tokenUrl,
      mcpServerUrl,
      updatedAt: Date.now(),
    };

    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.setCredentials(credential);
    }
    await this.setCredentials(credential);
  }

  /**
   * Get a token for a specific MCP server.
   *
   *
   * 日本語
   * 指定した MCP サーバーのトークンを取得します。
   * @param serverName The name of the MCP server
   *
   * MCP サーバーの名前
   * @returns The stored credentials or null if not found
   *
   * 保存済みの認証情報。見つからなければ null
   */
  async getCredentials(serverName: string): Promise<OAuthCredentials | null> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.getCredentials(serverName);
    }
    const tokens = await this.getAllCredentials();
    return tokens.get(serverName) || null;
  }

  /**
   * Remove a token for a specific MCP server.
   *
   *
   * 日本語
   * 指定した MCP サーバーのトークンを削除します。
   * @param serverName The name of the MCP server
   *
   * MCP サーバーの名前
   */
  async deleteCredentials(serverName: string): Promise<void> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.deleteCredentials(serverName);
    }
    const tokens = await this.getAllCredentials();

    if (tokens.delete(serverName)) {
      const tokenArray = Array.from(tokens.values());
      const tokenFile = this.getTokenFilePath();

      try {
        if (tokenArray.length === 0) {
          // Remove file if no tokens left
          //
          // 日本語
          // トークンが残らなければファイルを削除します。
          await fs.unlink(tokenFile);
        } else {
          await atomicWriteFile(
            tokenFile,
            JSON.stringify(tokenArray, null, 2),
            { mode: 0o600, forceMode: true, noFollow: true },
          );
          warnPlaintextTokenStorage(tokenFile);
        }
      } catch (error) {
        debugLogger.error(
          `Failed to remove MCP OAuth token: ${getErrorMessage(error)}`,
        );
      }
    }
  }

  /**
   * Check if a token is expired.
   *
   *
   * 日本語
   * トークンの期限が切れているか確認します。
   * @param token The token to check
   *
   * 確認対象のトークン
   * @returns True if the token is expired
   *
   * 期限切れなら true
   */
  isTokenExpired(token: OAuthToken): boolean {
    if (!token.expiresAt) {
      return false; // No expiry, assume valid（有効期限の指定がなければ、有効として扱います。）
    }

    // Add a 5-minute buffer to account for clock skew
    //
    // 日本語
    // 時計のずれを見込んで5分の余裕を持たせます。
    const bufferMs = 5 * 60 * 1000;
    return Date.now() + bufferMs >= token.expiresAt;
  }

  /**
   * Clear all stored MCP OAuth tokens.
   *
   * 日本語
   * 保存された MCP の OAuth トークンをすべて消去します。
   */
  async clearAll(): Promise<void> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.clearAll();
    }
    try {
      const tokenFile = this.getTokenFilePath();
      await fs.unlink(tokenFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        debugLogger.error(
          `Failed to clear MCP OAuth tokens: ${getErrorMessage(error)}`,
        );
      }
    }
  }
}
