/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';

export type StartupIdeConnectionStatus =
  | { state: 'idle' }
  | { state: 'connecting' }
  | { state: 'connected' }
  | { state: 'failed'; message: string };

export enum AppEvent {
  OpenDebugConsole = 'open-debug-console',
  LogError = 'log-error',
  OauthDisplayMessage = 'oauth-display-message',
  OauthAuthUrl = 'oauth-auth-url',
  /**
   * A settings hot-reload changed the set of gated MCP servers pending
   * approval (e.g. an edit to a `workspace`/`project`-scoped server invalidated
   * its hash-bound approval). Drives the interactive approval dialog to
   * re-evaluate mid-session instead of only at startup. See issue #4615.
   *
   * 日本語
   * 設定の即時再読み込みで承認待ちの MCP サーバーが変わった。
   * たとえば `workspace` または `project` のサーバー設定を編集すると、
   * ハッシュにひも付いた承認が無効になる。このイベントにより、対話型の承認ダイアログが
   * 起動時だけでなくセッション中にも再判定する。issue #4615 を参照。
   */
  McpPendingApprovalChanged = 'mcp-pending-approval-changed',
  /** A `/hooks` reload left the workspace's project hooks awaiting approval. （`/hooks` による再読み込み後、ワークスペースのプロジェクトフックが承認待ちになった。） */
  ProjectHooksPendingApprovalChanged = 'project-hooks-pending-approval-changed',
  LspStatusChanged = 'lsp-status-changed',
  ExtensionContentChanged = 'extension-content-changed',
  ExtensionRefreshNeeded = 'extension-refresh-needed',
  ExtensionsReloadStarted = 'extensions-reload-started',
  ExtensionsReloaded = 'extensions-reloaded',
  StartupIdeConnectionStatusChanged = 'startup-ide-connection-status-changed',
}

export const appEvents = new EventEmitter();
