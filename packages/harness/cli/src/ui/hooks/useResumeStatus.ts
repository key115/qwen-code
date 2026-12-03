/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { I18nService } from '@qwen-code/core';

import { useEffect, useState } from 'react';
import {
  CoreEvent,
  coreEvents,
  type McpClient,
  MCPServerStatus,
} from '@qwen-code/core';
import { useI18nService } from '../i18n/index.js';

// 【補足】このファイルの役割: セッション再開（/resume など）中にステータス行へ出す文言を作るフック。
// 再開中に MCP サーバーの接続が進むと「セッションを再開中（MCP 2/5 接続済み、待機中: a, b, c 他 2 件）」のような
// 進捗を i18n 文言で組み立てて返す。
// - 呼び出し元: packages/harness/cli/src/ui/components/StatusRow.tsx（uiState.isResuming を active に渡す）。
// 定数は「待機中サーバー名を何件まで列挙するか」。それ以上は「他 N 件」とまとめる。
const MAX_DISPLAYED_WAITING_SERVERS = 3;

interface McpConnectionSnapshot {
  connected: number;
  total: number;
  connecting: string[];
}

// 【補足】MCP クライアント一覧から、接続済み件数・総数・未接続（接続中）サーバー名を集計する。
function snapshotMcpConnection(
  clients: Map<string, McpClient>,
): McpConnectionSnapshot {
  let connected = 0;
  const connecting: string[] = [];

  for (const [name, client] of clients.entries()) {
    if (client.getStatus() === MCPServerStatus.CONNECTED) {
      connected += 1;
    } else {
      connecting.push(name);
    }
  }

  return { connected, total: clients.size, connecting };
}

function formatMcpConnectionStatus(
  snapshot: McpConnectionSnapshot,
  t: I18nService['get'],
): string {
  const progress = t('status.mcp.connecting', {
    connected: snapshot.connected,
    total: snapshot.total,
  });
  if (snapshot.connecting.length === 0) {
    return progress;
  }

  const displayedServers = snapshot.connecting
    .slice(0, MAX_DISPLAYED_WAITING_SERVERS)
    .join(', ');
  const remaining = snapshot.connecting.length - MAX_DISPLAYED_WAITING_SERVERS;
  const suffix =
    remaining > 0 ? t('status.mcp.more', { count: remaining }) : '';
  return t('status.mcp.waiting', {
    progress,
    servers: displayedServers,
    suffix,
  });
}

/**
 * Projects resume-time MCP initialization into the foreground status lane.
 * The event subscription only exists while a session is actively resuming.
 */
// セッション再開時の MCP 初期化状況をフォアグラウンドのステータス欄に表示する。
// 実際に再開処理を行っている間だけイベントを購読する。
export function useResumeStatus(active: boolean): string {
  const i18n = useI18nService();
  const [mcpSnapshot, setMcpSnapshot] = useState<McpConnectionSnapshot | null>(
    null,
  );

  // 【補足】active になるたびに前回の集計を消し、再開中だけ McpClientUpdate を購読する。
  // クライアントが 1 つもなければ MCP 部分は表示しない（null）。
  useEffect(() => {
    setMcpSnapshot(null);
    if (!active) {
      return;
    }

    const onChange = (payload?: { clients?: Map<string, McpClient> }) => {
      const clients = payload?.clients;
      setMcpSnapshot(
        clients && clients.size > 0 ? snapshotMcpConnection(clients) : null,
      );
    };

    coreEvents.on(CoreEvent.McpClientUpdate, onChange);
    return () => {
      coreEvents.off(CoreEvent.McpClientUpdate, onChange);
    };
  }, [active]);

  const resumeStatus = i18n.get('status.resume.session');
  return mcpSnapshot
    ? i18n.get('status.resume.withMcp', {
        resume: resumeStatus,
        status: formatMcpConnectionStatus(mcpSnapshot, i18n.get),
      })
    : resumeStatus;
}
