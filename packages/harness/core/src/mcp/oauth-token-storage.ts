/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { coreEvents } from '../utils/events.js';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { resourceUrlFromServerUrl  } from '@modelcontextprotocol/client';
import { Storage } from '../config/storage.js';
import { getErrorMessage } from '../utils/errors.js';
import { runLogger } from '../utils/runLogger.js';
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
import type { MCPServerConfig } from './mcpServerConfig.js';
import {
  mcpOAuthCredentialIdentity,
  normalizeMcpServerUrl,
  type McpOAuthCredentialIdentity,
} from './oauthCredentialIdentity.js';
import {
  lockMcpOAuthCredential,
  withMcpOAuthCredentialLock,
} from './oauthFileLock.js';
import {
  withFileLock,
  LockLostError,
  type FileLock,
} from '../utils/fileLock.js';
import { writeFileAtomic } from '../utils/fileWriteUtils.js';

// 【補足】このファイルの役割: リモート MCP サーバーの OAuth トークン（アクセストークン・リフレッシュトークン等）を
// 永続化・取得・削除する。保存先は既定で JSON ファイル（Storage.getMcpOAuthTokensPath()）。
// 環境変数 FORCE_ENCRYPTED_FILE_ENV_VAR が 'true' のときは HybridTokenStorage（OS のキーチェーン、
// 使えなければ暗号化ファイル）に委譲する。
// 2 つのクラスがある:
// - MCPOAuthTokenStorage: サーバー名をキーにした素朴な保存（旧来の方式・ローカル OAuth 以外用）
// - ServerTokenStorage: oauthCredentialIdentity.ts の認証 ID（名前＋URL 等のハッシュ）をキーにした保存。
//   旧形式（名前だけのキー）からの移行と、プロセス間ロック（oauthFileLock.ts）による競合防止を行う
// 主な呼び出し元: connector/oauth/provider.ts（OAuth フロー）、harness/cli の ui/components/mcpAuthSession.ts、
// thread-manager/mcp/admin/daemonMcpService.ts（MCP 認証の管理操作）。

/** Tokens are readable by their owner only. （トークンファイルは所有者だけが読み書きできる権限（0600）で書く） */
const PRIVATE_FILE = { encoding: 'utf-8', mode: 0o600 } as const;

/**
 * Class for managing OAuth token storage and retrieval.
 * Pass a custom `tokenFilePath` to store tokens in a protocol-specific file.
 *
 * 日本語
 * OAuth トークンの保存と取得を管理するクラス。
 * 独自の `tokenFilePath` を渡すと、プロトコル固有のファイルにトークンを保存できる。
 */
export class MCPOAuthTokenStorage implements TokenStorage {
  private readonly hybridTokenStorage: HybridTokenStorage;
  private readonly useEncryptedFile =
    process.env[FORCE_ENCRYPTED_FILE_ENV_VAR] === 'true';
  private readonly customTokenFilePath?: string;

  constructor(
    tokenFilePath?: string,
    serviceName: string = DEFAULT_SERVICE_NAME,
  ) {
    this.customTokenFilePath = tokenFilePath;
    this.hybridTokenStorage = new HybridTokenStorage(serviceName);
  }

  /** Local OAuth binds to one identity; other servers retain name-keyed storage. （ローカル OAuth は 1 つの認証 ID に紐づける。それ以外のサーバーは従来どおり名前キーで保存） */
  static forServer(
    serverName: string,
    config: MCPServerConfig | undefined,
  ): MCPOAuthTokenStorage {
    const identity = config && mcpOAuthCredentialIdentity(serverName, config);
    return identity ? new ServerTokenStorage(identity) : new MCPOAuthTokenStorage();
  }

  /** Without config, clear all identities of this name except plugin entries. （設定なしで、この名前に属する全認証 ID の認証情報を消す。プラグインのエントリは除く） */
  static deleteCredentialsByServerName(serverName: string): Promise<void> {
    // Under the name's write lock, so a move cannot slip between finding the
    // entries and deleting them.
    // （名前の write ロックを取ったうえで行う。エントリを見つけてから削除するまでの間に、
    // 別プロセスによる移行（move）が割り込まないようにするため）
    // 【補足】キーが `serverName` そのもの（旧形式）か `serverName|<ハッシュ>`（認証 ID 形式）のものを全部消す。
    return withMcpOAuthCredentialLock(
      'write',
      serverName,
      async (assertHeld) => {
        const storage = new MCPOAuthTokenStorage();
        for (const { serverName: key } of (
          await storage.getAllCredentials()
        ).values()) {
          if (key === serverName || key.startsWith(`${serverName}|`)) {
            assertHeld();
            await storage.deleteCredentials(key);
          }
        }
      },
    );
  }

  /** The key credentials for `serverName` are stored under. （`serverName` の認証情報を保存するキー） */
  credentialKey(serverName: string): string {
    return serverName;
  }

  /** Plain name-keyed storage needs no migration. （単純な名前キーの保存では旧形式からの移行は不要） */
  async adoptLegacy(): Promise<void> {}

  /**
   * Get the path to the token storage file.
   * （日本語: トークン保存ファイルのパスを返す。コンストラクタで指定がなければ既定のパス）
   *
   * @returns The full path to the token storage file
   */
  private getTokenFilePath(): string {
    return this.customTokenFilePath ?? Storage.getMcpOAuthTokensPath();
  }

  /**
   * Ensure the config directory exists.
   * （日本語: 設定ディレクトリ（トークンファイルの親ディレクトリ）が存在することを保証する）
   */
  private async ensureConfigDir(): Promise<void> {
    const configDir = path.dirname(this.getTokenFilePath());
    await fs.mkdir(configDir, { recursive: true });
  }

  /**
   * Load all stored MCP OAuth tokens.
   *
   * 日本語
   * 保存されている MCP OAuth トークンをすべて読み込む。戻り値は「保存キー（serverName）→ 認証情報」の Map。
   * 【補足】ファイルには OAuthCredentials の配列が JSON で入っている。ファイルが無い（ENOENT）場合は空の Map を
   * 返し、壊れている等その他のエラーは UI にエラー通知（coreEvents.emitFeedback）したうえで空の Map を返す。
   *
   * @returns A map of server names to credentials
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
      // （ファイルが存在しないか不正な形式なら、空の Map を返す）
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        coreEvents.emitFeedback(
          'error',
          `Failed to load MCP OAuth tokens: ${getErrorMessage(error)}`,
          error,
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

  // 【補足】1 件の認証情報を追加/上書き保存する。beforeWrite は実際に書き込む直前に呼ばれるコールバックで、
  // 呼び出し側がここで例外を投げると書き込みを中止できる（ロックを失っていないか等の最終確認に使う）。
  async setCredentials(
    credentials: OAuthCredentials,
    beforeWrite?: () => void,
  ): Promise<void> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.setCredentials(
        credentials,
        ...(beforeWrite ? [beforeWrite] : []),
      );
    }
    const tokenFile = this.getTokenFilePath();
    // Read, change and write as one step, so a save from another process in
    // between is not lost.
    // （読み込み・変更・書き込みを 1 つの操作として行う。途中で別プロセスが保存した内容が失われないように）
    // 【補足】ロックなしだと「A が読む → B が読む → A が書く → B が書く」で A の変更が消える（lost update）。
    // writeFileAtomic は一時ファイルに書いてからリネームするので、書き込み途中の壊れたファイルが残らない。
    await withFileLock(tokenFile, async (assertHeld) => {
      const tokens = await this.getAllCredentials();
      tokens.set(credentials.serverName, credentials);
      try {
        await writeFileAtomic(
          tokenFile,
          JSON.stringify(Array.from(tokens.values()), null, 2),
          {
            ...PRIVATE_FILE,
            beforeWrite: () => {
              assertHeld();
              beforeWrite?.();
            },
          },
        );
      } catch (error) {
        coreEvents.emitFeedback(
          'error',
          `Failed to save MCP OAuth token: ${getErrorMessage(error)}`,
          error,
        );
        throw error;
      }
    });
  }

  /**
   * Save a token for a specific MCP server.
   *
   * @param serverName The name of the MCP server
   * @param token The OAuth token to save
   * @param clientId Optional client ID used for this token
   * @param tokenUrl Optional token URL used for this token
   *
   * 日本語
   * 特定の MCP サーバーのトークンを保存する。
   * 引数: serverName = MCP サーバー名（保存キー）、token = 保存する OAuth トークン、clientId = このトークンに
   * 使ったクライアント ID（任意）、tokenUrl = トークン取得に使った URL（任意）、mcpServerUrl = MCP サーバーの URL（任意）。
   * 【補足】resource は OAuth の resource indicator（RFC 8707）。_expectedToken は基底クラスでは使わず、
   * サブクラス ServerTokenStorage が「認可中に別プロセスがトークンを変えていないか」の確認に使う。
   * @param mcpServerUrl Optional MCP server URL
   */
  async saveToken(
    serverName: string,
    token: OAuthToken,
    clientId?: string,
    tokenUrl?: string,
    mcpServerUrl?: string,
    resource?: string,
    beforeWrite?: () => void,
    _expectedToken?: OAuthToken | null,
  ): Promise<void> {
    await this.ensureConfigDir();

    const credential: OAuthCredentials = {
      serverName,
      token,
      clientId,
      tokenUrl,
      mcpServerUrl,
      resource,
      ...(token.issuer ? { issuer: token.issuer } : {}),
      updatedAt: Date.now(),
    };

    await this.setCredentials(
      credential,
      ...(beforeWrite ? [beforeWrite] : []),
    );
  }

  /** Persist the dynamically registered client id under its issuer. （動的クライアント登録で得たクライアント ID を、発行者（issuer）とともに保存する） */
  async saveClientInformation(
    serverName: string,
    clientId: string,
    issuer: string | undefined,
  ): Promise<void> {
    const existing = await this.getCredentials(serverName);
    if (!existing) return;
    await this.setCredentials({
      ...existing,
      clientId,
      ...(issuer ? { issuer } : {}),
    });
  }

  /** Replace only the token that was refreshed, preserving newer stored state. （更新元のトークンが保存されたままの場合だけ置き換え、より新しい保存状態は壊さない） */
  async saveRefreshedToken(
    serverName: string,
    refreshedFrom: OAuthToken,
    token: OAuthToken,
    clientId?: string,
    tokenUrl?: string,
    mcpServerUrl?: string,
    resource?: string,
    beforeWrite?: () => void,
  ): Promise<boolean> {
    // 【補足】リフレッシュ中に別プロセスが先に新しいトークンを保存していたら、上書きせず false を返す
    // （古いリフレッシュ結果で新しいトークンを潰さないための楽観的な確認）。
    // 新しいトークンに issuer が無ければ、更新元の issuer を引き継ぐ。
    if (
      !isSameToken(
        (await this.getCredentials(serverName))?.token,
        refreshedFrom,
      )
    ) {
      return false;
    }
    const nextToken =
      token.issuer === undefined && refreshedFrom.issuer !== undefined
        ? { ...token, issuer: refreshedFrom.issuer }
        : token;
    await this.saveToken(
      serverName,
      nextToken,
      clientId,
      tokenUrl,
      mcpServerUrl,
      resource,
      ...(beforeWrite ? [beforeWrite] : []),
    );
    return true;
  }

  /** Delete only the rejected token, preserving newer stored state. （拒否されたトークンがまだ保存されている場合だけ削除し、より新しい保存状態は壊さない） */
  async deleteInvalidToken(
    serverName: string,
    token: OAuthToken,
  ): Promise<boolean> {
    if (!isSameToken((await this.getCredentials(serverName))?.token, token)) {
      return false;
    }
    await this.deleteCredentials(serverName);
    return true;
  }

  /**
   * Get a token for a specific MCP server.
   *
   * @param serverName The name of the MCP server
   *
   * 日本語
   * 特定の MCP サーバーのトークン（認証情報）を取得する。見つからなければ null を返す。
   * @returns The stored credentials or null if not found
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
   * 特定の MCP サーバーのトークンを削除する。
   * 【補足】setCredentials と同様にファイルロック下で読み込み→削除→書き込みを行う。最後の 1 件を消したら
   * ファイル自体を削除する。ロックを失った場合（LockLostError）だけは呼び出し元へ例外を伝え、
   * それ以外の失敗は UI にエラー通知するだけで握りつぶす。
   * @param serverName The name of the MCP server
   */
  async deleteCredentials(serverName: string): Promise<void> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.deleteCredentials(serverName);
    }
    const tokenFile = this.getTokenFilePath();
    await withFileLock(tokenFile, async (assertHeld) => {
      const tokens = await this.getAllCredentials();
      if (!tokens.delete(serverName)) return;
      const tokenArray = Array.from(tokens.values());
      try {
        if (tokenArray.length === 0) {
          // Remove file if no tokens left
          // （トークンが 1 件も残らなければファイルを削除する）
          assertHeld();
          await fs.unlink(tokenFile);
        } else {
          await writeFileAtomic(
            tokenFile,
            JSON.stringify(tokenArray, null, 2),
            { ...PRIVATE_FILE, beforeWrite: assertHeld },
          );
        }
      } catch (error) {
        if (error instanceof LockLostError) throw error;
        coreEvents.emitFeedback(
          'error',
          `Failed to remove MCP OAuth token: ${getErrorMessage(error)}`,
          error,
        );
      }
    });
  }

  /**
   * Check if a token is expired.
   *
   * @param token The token to check
   *
   * 日本語
   * トークンが期限切れかどうかを判定する。期限切れなら true。
   * @returns True if the token is expired
   */
  isTokenExpired(token: OAuthToken): boolean {
    if (!token.expiresAt) {
      return false; // No expiry, assume valid （有効期限が設定されていなければ、有効とみなす）
    }

    // Add a 5-minute buffer to account for clock skew
    // （端末とサーバーの時計のずれを考慮し、5 分の余裕を持たせる。期限の 5 分前から期限切れ扱い）
    const bufferMs = 5 * 60 * 1000;
    return Date.now() + bufferMs >= token.expiresAt;
  }

  /**
   * Clear all stored MCP OAuth tokens.
   *
   * 日本語
   * 保存されている MCP OAuth トークンをすべて消去する（トークンファイルを削除する）。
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
        coreEvents.emitFeedback(
          'error',
          `Failed to clear MCP OAuth tokens: ${getErrorMessage(error)}`,
          error,
        );
      }
    }
  }
}

// 【補足】2 つのトークンが同一か（アクセストークンとリフレッシュトークンの両方が一致するか）を判定する。
// 保存済みトークンが「自分が知っているトークン」のままかを確かめ、他プロセスによる更新を検出するのに使う。
function isSameToken(
  stored: OAuthToken | undefined,
  token: OAuthToken,
): boolean {
  return (
    !!stored &&
    stored.accessToken === token.accessToken &&
    stored.refreshToken === token.refreshToken
  );
}

/** The resource a sign-in used, derived from the address it recorded. （サインイン時に使われた resource を、記録されたアドレスから導出する） */
function legacyResource(recorded: string | undefined): string | undefined {
  if (!recorded) return undefined;
  try {
    // 【補足】MCP SDK のヘルパーで、サーバー URL から resource（フラグメント除去などをした URL）を得る。
    return resourceUrlFromServerUrl(recorded).href;
  } catch {
    return undefined;
  }
}

/** `$VAR`, `${VAR}`: an address recorded as written in the config. （`$VAR` や `${VAR}` を含む = 設定の記述が展開されずに記録されたアドレス） */
// 【補足】`$` の直後に英数字か `{` が続くものにマッチする正規表現。
const VARIABLE_REFERENCE = /\$(?:\w|\{)/;

/** Identity-bound storage with legacy fallback and best-effort same-name locking. （認証 ID に紐づく保存。旧形式へのフォールバックと、同名に対するベストエフォートのロック付き） */
// 【補足】forServer() が返すサブクラス。保存キーを認証 ID（identity.key）に固定し、各メソッドの serverName
// 引数は無視する（`_serverName` のように `_` 始まりの引数名は「未使用」を示す慣習）。
// 旧形式のキー（サーバー名そのもの、または `plugin:<プラグイン名>:<サーバー名>`）に保存された認証情報も、
// URL が一致すれば「自分のもの」として読み、保存・削除時には旧形式のエントリを片付ける。
// 書き込み系の操作はすべて underWriteLock()（旧形式キー＝サーバー名単位のプロセス間ロック）の中で行う。
// `override` は親クラスのメソッドを上書きしていることを明示するキーワード（Java の @Override に相当）。
class ServerTokenStorage extends MCPOAuthTokenStorage {
  constructor(private readonly identity: McpOAuthCredentialIdentity) {
    super();
  }

  override credentialKey(): string {
    return this.identity.key;
  }

  override async getCredentials(): Promise<OAuthCredentials | null> {
    const direct = await super.getCredentials(this.identity.key);
    if (direct) return direct;
    const legacy = await this.legacyCredentials();
    if (legacy) return legacy;
    // A move may have run between the two reads; ask the new key once more.
    // （2 回の読み込みの間に移行（move）が実行されたかもしれないので、新しいキーにもう一度問い合わせる）
    // 【補足】読み込み順: 新キー → 旧形式キー → 新キー（再確認）。
    return super.getCredentials(this.identity.key);
  }

  override async saveToken(
    _serverName: string,
    token: OAuthToken,
    clientId?: string,
    tokenUrl?: string,
    _mcpServerUrl?: string,
    resource?: string,
    beforeWrite?: () => void,
    expectedToken?: OAuthToken | null,
  ): Promise<void> {
    // 【補足】処理の流れ:
    // 1. write ロックを取得し、まだ保持していることを確認
    // 2. expectedToken が指定されていれば、現在の保存内容がそれと一致するか確認する
    //    （null = 「何も保存されていないはず」）。一致しなければ認可中に他で変更されたとして例外
    // 3. beforeWrite（中止チェック）を呼んでから保存し、旧形式のエントリを削除する（store）
    // 4. 保存後にもう一度 beforeWrite を呼び、中止されていたら書いたトークンを削除して例外を再送出
    await this.underWriteLock(async (assertHeld) => {
      assertHeld();
      if (expectedToken !== undefined) {
        const current = (await this.getCredentials())?.token;
        if (
          expectedToken === null
            ? current !== undefined
            : !isSameToken(current, expectedToken)
        )
          throw new Error('OAuth credentials changed during authorization');
      }
      beforeWrite?.();
      await this.store(token, clientId, tokenUrl, resource, () => {
        assertHeld();
        beforeWrite?.();
      });
      // Native Keychain cannot abort an issued write. Keep the identity lock
      // until a revoked result is removed, before another writer may proceed.
      // （ネイティブのキーチェーンは、一度発行した書き込みを中止できない。取り消された（revoked）結果が
      // 削除されるまで認証 ID のロックを保持し、その後で他の書き込み側が進めるようにする）
      try {
        beforeWrite?.();
      } catch (error) {
        assertHeld();
        if (await this.holds(token)) await this.deleteStored();
        throw error;
      }
    });
  }

  // 【補足】既存の認証情報がある場合だけ、クライアント ID と issuer を更新する（ロック下で実行）。
  override saveClientInformation(
    _serverName: string,
    clientId: string,
    issuer: string | undefined,
  ): Promise<void> {
    return this.underWriteLock(async (assertHeld) => {
      const existing = await this.getCredentials();
      if (!existing) return;
      await this.setCredentials(
        {
          ...existing,
          serverName: this.identity.key,
          clientId,
          ...(issuer ? { issuer } : {}),
        },
        assertHeld,
      );
    });
  }

  // 【補足】基底クラス版と同じ「更新元トークンがまだ保存されていれば置き換える」処理を、ロック下で
  // saveToken と同様の中止チェック付きで行う。置き換えたら true、他で更新済みなら false。
  override saveRefreshedToken(
    _serverName: string,
    refreshedFrom: OAuthToken,
    token: OAuthToken,
    clientId?: string,
    tokenUrl?: string,
    _mcpServerUrl?: string,
    resource?: string,
    beforeWrite?: () => void,
  ): Promise<boolean> {
    return this.underWriteLock(async (assertHeld) => {
      if (!(await this.holds(refreshedFrom))) return false;
      assertHeld();
      const nextToken =
        token.issuer === undefined && refreshedFrom.issuer !== undefined
          ? { ...token, issuer: refreshedFrom.issuer }
          : token;
      beforeWrite?.();
      await this.store(nextToken, clientId, tokenUrl, resource, () => {
        assertHeld();
        beforeWrite?.();
      });
      try {
        beforeWrite?.();
      } catch (error) {
        assertHeld();
        if (await this.holds(nextToken)) await this.deleteStored();
        throw error;
      }
      return true;
    });
  }

  override deleteCredentials(): Promise<void> {
    return this.underWriteLock(async (assertHeld) => {
      assertHeld();
      await this.deleteStored();
    });
  }

  override deleteInvalidToken(
    _serverName: string,
    token: OAuthToken,
  ): Promise<boolean> {
    return this.underWriteLock(async (assertHeld) => {
      if (!(await this.holds(token))) return false;
      assertHeld();
      await this.deleteStored();
      return true;
    });
  }

  /** Whether `token` is what is stored. Call under the write lock. （`token` が現在保存されているものと同じか。write ロック中に呼ぶこと） */
  private async holds(token: OAuthToken): Promise<boolean> {
    return isSameToken((await this.getCredentials())?.token, token);
  }

  // 【補足】認証 ID のキーで保存し、旧形式のエントリを片付ける共通処理。
  private async store(
    token: OAuthToken,
    clientId: string | undefined,
    tokenUrl: string | undefined,
    resource: string | undefined,
    beforeWrite?: () => void,
  ): Promise<void> {
    // The resolved address, whatever spelling the caller had.
    // （呼び出し側の表記にかかわらず、解決・正規化済みのアドレスを記録する）
    await super.saveToken(
      this.identity.key,
      token,
      clientId,
      tokenUrl,
      this.identity.url,
      resource,
      ...(beforeWrite ? [beforeWrite] : []),
    );
    await this.dropLegacy();
  }

  private async deleteStored(): Promise<void> {
    await super.deleteCredentials(this.identity.key);
    await this.dropLegacy();
  }

  /** Claim matching legacy credentials under the shared name lock. （共有の名前ロックの下で、自分に該当する旧形式の認証情報を引き取る（移行する）） */
  override async adoptLegacy(): Promise<void> {
    // Most connections have nothing to move; only those take the lock.
    // （ほとんどの接続には移行対象がない。移行対象がある接続だけがロックを取る）
    // 【補足】ロック取得前の確認 → ロック取得 → ロック下で再確認、という「ダブルチェック」の形になっている。
    if (!(await this.legacyCredentials())) return;
    let lock: FileLock | undefined;
    try {
      lock = await lockMcpOAuthCredential('write', this.identity.legacyKey);
      // A save or a clear may have run while this waited.
      // （ロック待ちの間に保存や消去が実行されたかもしれないので、もう一度確認する）
      const legacy = await this.legacyCredentials();
      if (!legacy) return;
      if (await super.getCredentials(this.identity.key)) {
        // Interrupted moves may leave a copy that another matching identity can claim.
        // （中断された移行が、該当する別の認証 ID に引き取られうるコピーを残しているかもしれない。
        // 新キー側に既に保存があるので、旧形式のコピーは削除するだけにする）
        lock.assertHeld();
        await this.dropLegacy();
        return;
      }
      lock.assertHeld();
      await this.setCredentials({
        ...legacy,
        serverName: this.identity.key,
        mcpServerUrl: this.identity.url,
        // Resource spelling must survive identity URL normalization.
        // （resource の表記は、認証 ID 側の URL 正規化の影響を受けずに元のまま残す必要がある）
        resource: legacy.resource ?? legacyResource(legacy.mcpServerUrl),
      });
      await this.dropLegacy();
    } catch (error) {
      runLogger.warn(
        `[mcp-oauth] legacy credentials not moved for ${this.identity.legacyKey}: ${getErrorMessage(error)}`,
      );
    } finally {
      await lock?.release().catch((error) => {
        runLogger.warn(
          `[mcp-oauth] write lock for ${this.identity.legacyKey} could not be released`,
          error,
        );
      });
    }
  }

  private underWriteLock<T>(
    action: (assertHeld: () => void) => Promise<T>,
  ): Promise<T> {
    return withMcpOAuthCredentialLock('write', this.identity.legacyKey, action);
  }

  // 【補足】旧形式のキーに保存された、自分に該当する認証情報を探す。まずサーバー名そのもののキー、
  // 次にプラグイン用の旧キーを見る。企業管理（enterprise）のサーバーには旧形式が存在しないので常に null。
  private async legacyCredentials(): Promise<OAuthCredentials | null> {
    if (this.identity.enterprise) return null;
    const bare = await super.getCredentials(this.identity.legacyKey);
    if (bare && this.isOurs(bare)) return bare;
    const pluginKey = this.identity.legacyPluginKey;
    if (!pluginKey) return null;
    const plugin = await super.getCredentials(pluginKey);
    return plugin && this.isOurs(plugin) ? plugin : null;
  }

  // 【補足】旧形式の認証情報が自分（この認証 ID）のものか判定する。記録された URL を正規化して比較する。
  // URL が記録されていない、または `${VAR}` のような未展開の参照で比較できない場合は、プラグイン以外の
  // サーバーなら自分のものとみなす（同名のプラグインサーバーに誤ってトークンを渡さないため）。
  private isOurs(legacy: OAuthCredentials): boolean {
    const recorded = legacy.mcpServerUrl;
    if (!recorded || VARIABLE_REFERENCE.test(recorded)) {
      return !this.identity.fromPlugin;
    }
    return normalizeMcpServerUrl(recorded) === this.identity.url;
  }

  private async dropLegacy(): Promise<void> {
    if (this.identity.enterprise) return;
    await this.deleteLegacyIfOurs(this.identity.legacyKey);
    // The old plugin key names this plugin's server and nothing else, so a
    // save or a clear removes it even when it recorded no address.
    // （旧プラグインキーはこのプラグインのこのサーバーだけを指すので、アドレスが記録されていなくても
    // 保存・消去のときに削除する）
    const pluginKey = this.identity.legacyPluginKey;
    if (pluginKey) await super.deleteCredentials(pluginKey);
  }

  private async deleteLegacyIfOurs(key: string): Promise<void> {
    const legacy = await super.getCredentials(key);
    if (legacy && this.isOurs(legacy)) await super.deleteCredentials(key);
  }
}
