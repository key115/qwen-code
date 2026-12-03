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

// 【補足】このファイルの役割: デーモンの MCP 管理操作（queries.ts / writes.ts /
// authorization.ts / poolSync.ts / enterprise.ts）が必要とする「プロセス側の機能」を
// インターフェース DaemonMcpContext として抽象化する。実装は daemonMcpService.ts の
// DaemonMcpService が提供し、各操作関数はこの型だけに依存する（テストでモックを差し込みやすい）。
// 用語: プール（pool）＝プロセス全体で共有する MCP サーバー接続の集合（McpManager が管理）。
// メソッド名の後ろの `?`（resolveEnterprise? など）は「実装が省略可能なメソッド」を表す。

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

// 【補足】製品が authMethodOf を提供しない場合の既定の認可方式判定: リモート（url または
// httpUrl を持つ HTTP 系）サーバーは OAuth の可能性ありとして 'oauth'、stdio 等は 'none'。
export function defaultMcpAuthMethod(config: MCPServerConfig): McpAuthMethod {
  return config.url !== undefined || config.httpUrl !== undefined
    ? 'oauth'
    : 'none';
}

// 【補足】McpManager が無い（MCP を動かさないモード）なら MCP_UNAVAILABLE エラーにする。
// 戻り値は undefined を含まない McpManager 型になるので、呼び出し側で null チェック不要。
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
