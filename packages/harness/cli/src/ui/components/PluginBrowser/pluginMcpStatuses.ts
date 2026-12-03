/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プラグインが提供する MCP（Model Context Protocol）サーバーについて、
// 実行中セッションの接続状態を /plugins 画面用の状態（connected / pending / needs-auth / disabled / failed）に変換する。
// - 呼び出し元: useInstalledPluginItems.ts（状態収集と変更イベントの購読）。
// - MCP サーバーは外部ツールを AI に提供する別プロセス/リモートサービスで、接続や OAuth 認証の状態を持つ。
import {
  MCPServerStatus,
  coreEvents,
  CoreEvent,
  mcpServerRequiresOAuth,
  type Config,
  type PluginMcpServerStatus,
} from '@qwen-code/core';
import {
  McpServerEnablementManager,
  normalizeServerId,
} from '../../../config/mcp/mcpServerEnablement.js';

/**
 * Project live MCP state onto the status vocabulary rendered under /plugins.
 * The plugin's enabled flag only decides whether a server is disabled; every
 * other state comes from the session MCP manager.
 */
// MCP の現在の状態を /plugins の表示用の状態に変換する。
// プラグインの有効フラグから判定するのはサーバーが無効かどうかだけで、それ以外の状態はセッションの MCP マネージャーから得る。
export function collectPluginMcpServerStatuses(
  config: Config | null | undefined,
  serverNames: Iterable<string>,
): Map<string, PluginMcpServerStatus> {
  const statuses = new Map<string, PluginMcpServerStatus>();
  const manager = config?.getMcpClientManager();
  if (!config || !manager) return statuses;

  // 【補足】判定の優先順位:
  //   1. セッションの MCP マネージャーにまだ登録されていない → pending（起動待ち）
  //   2. ユーザー設定で無効化されている → disabled
  //   3. ホストのポリシーでブロック、または設定エラーあり → failed
  //   4. それ以外はマネージャーの接続状態を toPluginStatus で変換
  // `[...new Set(x)]` は重複除去してから配列化する定番の書き方。
  const names = [...new Set(serverNames)];
  const servers = manager.getMcpServers();
  const displayStates = McpServerEnablementManager.getInstance().getAllDisplayStates(
    names,
    config.getLoadedSettings(),
  );

  for (const name of names) {
    if (!(name in servers)) {
      statuses.set(name, 'pending');
    } else if (displayStates[normalizeServerId(name)]?.enabled === false) {
      statuses.set(name, 'disabled');
    } else if (
      manager.isMcpServerBlockedByHostPolicy(name) ||
      manager.getMcpServerConfigurationError(name)
    ) {
      statuses.set(name, 'failed');
    } else {
      statuses.set(name, toPluginStatus(name, manager.getServerStatus(name)));
    }
  }
  return statuses;
}

// 【補足】core 側の詳細な MCPServerStatus を UI 用の 5 状態に集約する。
// 切断（DISCONNECTED）でも OAuth が必要なサーバーなら「認証待ち（needs-auth）」として案内する。
function toPluginStatus(
  name: string,
  status: MCPServerStatus,
): PluginMcpServerStatus {
  switch (status) {
    case MCPServerStatus.CONNECTED:
      return 'connected';
    case MCPServerStatus.CONNECTING:
    case MCPServerStatus.DISCONNECTING:
      return 'pending';
    case MCPServerStatus.AUTH_REQUIRED:
      return 'needs-auth';
    case MCPServerStatus.DISABLED:
      return 'disabled';
    case MCPServerStatus.DISCONNECTED:
      return mcpServerRequiresOAuth.has(name) ? 'needs-auth' : 'failed';
    case MCPServerStatus.BLOCKED:
    default:
      return 'failed';
  }
}

/** Subscribe to MCP connection and enablement changes for the given listener. */
// 指定したリスナーで、MCP の接続状態と有効・無効の変更を購読する。
export function subscribeToPluginMcpChanges(listener: () => void): () => void {
  // 【補足】接続状態は coreEvents、有効/無効の切り替えは McpServerEnablementManager と、通知元が 2 つあるため両方購読する。
  // 戻り値は購読解除関数で、React の useEffect の cleanup で呼ばれる想定。
  coreEvents.on(CoreEvent.McpClientUpdate, listener);
  const unsubscribeEnablement =
    McpServerEnablementManager.getInstance().subscribe(listener);
  return () => {
    coreEvents.off(CoreEvent.McpClientUpdate, listener);
    unsubscribeEnablement();
  };
}
