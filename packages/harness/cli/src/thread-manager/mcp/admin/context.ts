/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  MCPServerConfig,
  McpManager,
  McpServerRegistration,
  OAuthToken,
} from '@qwen-code/core';
import type { McpAuthMethod, ResolvedMcpServer } from './queries.js';
import type { LoadedSettings } from '../../../config/settings.js';
import { DaemonMcpError } from './errors.js';

/** What the daemon MCP operations need from the process. */
// デーモンの MCP 操作がプロセスに求めるもの。
export interface DaemonMcpContext {
  resolveEnterprise?(
    serverId: string,
    allowDisabled?: boolean,
  ): ResolvedMcpServer;
  /** The process-wide pool; undefined in modes that do not run MCP. */
  // プロセス共通のプール。MCP を動かさないモードでは undefined。
  getMcpManager(): McpManager | undefined;
  /** Product classification of how a server authorizes (oauth/brokered/none). */
  // 製品が判定したサーバーの認可方式（oauth/brokered/none）。
  authMethodOf?(config: MCPServerConfig): McpAuthMethod;
  /** User-scope settings, re-read from disk. */
  // ディスクから読み直したユーザースコープの設定。
  readUserSettings(): LoadedSettings;
  /** With the server's config, only that server's own identity is read. */
  // サーバー設定を指定した場合は、そのサーバー自身の識別情報だけを読み取る。
  hasCredentials(
    serverName: string,
    config?: MCPServerConfig,
  ): Promise<boolean>;
  /**
   * Resolves true when some credentials existed. With the config, only that
   * server's own identity (and the keys it may have been stored under) goes;
   * without it, everything stored under the name, leaving plugin identities.
   */
  // 認証情報が存在した場合は true を返す。設定があれば、
  // そのサーバー自身の識別情報と過去の保存キーの分だけを削除する。
  // なければ同じ名前で保存された分を削除し、プラグインの識別情報は残す。
  deleteCredentials(
    serverName: string,
    config?: MCPServerConfig,
  ): Promise<boolean>;
  /**
   * Deletes the stored credentials only while they still hold `token`, so a
   * newer sign-in is never removed. Keeps them when they cannot be read.
   */
  // 保存済みの認証情報が今も `token` を含む場合だけ削除し、
  // 後から行ったサインインを消さない。読み取れない場合も保持する。
  deleteCredentialsIfToken(
    serverName: string,
    token: OAuthToken,
    config?: MCPServerConfig,
  ): Promise<void>;
  /**
   * The user-level registrations (settings entries and user-level plugins)
   * the daemon last gave the pool. Other sessions' servers are not in it.
   */
  // デーモンが最後にプールに渡したユーザースコープの登録（ユーザー設定の
  // 項目とユーザープラグイン）。他のセッションが管理するサーバーは含まない。
  userRegistrations(): readonly McpServerRegistration[];
  /**
   * Schedules the user settings after a write; never rejects. Management
   * batches collect connection work separately and wait outside coordination.
   */
  // 書き込み後にユーザー設定の反映を予約する。この呼び出しは reject しない。
  // 管理バッチでは接続処理を別に集め、調整区間の外で待つ。
  syncPool(): Promise<void>;
}

export function defaultMcpAuthMethod(config: MCPServerConfig): McpAuthMethod {
  return config.url !== undefined || config.httpUrl !== undefined
    ? 'oauth'
    : 'none';
}

export function requireManager(
  source: Pick<DaemonMcpContext, 'getMcpManager'>,
): McpManager {
  const manager = source.getMcpManager();
  if (!manager) {
    throw new DaemonMcpError(
      'MCP_UNAVAILABLE',
      'MCP is not running in this process.',
    );
  }
  return manager;
}
