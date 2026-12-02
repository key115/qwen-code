/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * useMCPHealth — subscribes to MCP server status changes from
 * `mcp-client`'s module-level listener API and re-renders consumers
 * with up-to-date counts. The Footer MCP health pill is the primary
 * consumer; the hook intentionally exposes raw counts (not just a
 * formatted label) so future surfaces (boot screen, tooltips) can
 * derive their own presentation.
 *
 * 日本語
 * useMCPHealth — `mcp-client` のモジュールレベルのリスナー API から MCP サーバーの状態変化を購読し、
 * 最新の件数で利用側を再レンダリングする。主な利用側はフッターの MCP ヘルス表示（ピル型の小さな表示）。
 * 将来の表示面（起動画面、ツールチップなど）が独自の見せ方を導き出せるよう、このフックは
 * 整形済みのラベルではなく、あえて生の件数を公開している。
 */

// 【補足】このファイルの役割は上記のとおり。主な呼び出し元: ui/components/mcp/MCPHealthPill.tsx。
// 状態の実体はコアの tools/mcp-status.ts がモジュールスコープで保持しており、ここではそのコピーを React state に持つ。
// 上のコメントの「`mcp-client` のリスナー API」は、core の tools/mcp-client.ts が tools/mcp-status.ts から
// 再エクスポートしているもの。ここでは実体のある mcp-status.js から直接 import している。
import { useEffect, useState } from 'react';
import {
  MCPServerStatus,
  addMCPStatusChangeListener,
  removeMCPStatusChangeListener,
  getAllMCPServerStatuses,
} from '@qwen-code/qwen-code-core/tools/mcp-status.js';

export interface MCPHealthSnapshot {
  /** Total servers tracked by the registry (configured + discovered). （レジストリが追跡しているサーバーの総数。設定済み＋検出済み。） */
  totalCount: number;
  /** Servers currently in `DISCONNECTED` — usually means failed connect / lost link. （現在 `DISCONNECTED` のサーバー数。通常は接続失敗か接続断を意味する。） */
  disconnectedCount: number;
  /** Servers in mid-handshake. Often transient during boot or reconnect. （ハンドシェイク中のサーバー数。起動時や再接続時の一時的な状態であることが多い。） */
  connectingCount: number;
  /** Servers currently `CONNECTED`. （現在 `CONNECTED` のサーバー数。） */
  connectedCount: number;
}

export function useMCPHealth(): MCPHealthSnapshot {
  const [servers, setServers] = useState<Map<string, MCPServerStatus>>(
    () => new Map(getAllMCPServerStatuses()),
  );

  useEffect(() => {
    const listener = (name: string, status: MCPServerStatus | undefined) => {
      setServers((prev) => {
        const next = new Map(prev);
        if (status === undefined) {
          // Server was removed from the registry (e.g. disabled via /mcp).
          // サーバーがレジストリから削除された（例: /mcp で無効化された）。
          next.delete(name);
        } else {
          next.set(name, status);
        }
        return next;
      });
    };
    addMCPStatusChangeListener(listener);
    // Resync once on mount in case the registry transitioned between
    // the initial snapshot capture and listener attachment.
    //
    // 日本語
    // 初期スナップショットの取得からリスナー登録までの間にレジストリの状態が変わった場合に備え、
    // マウント時に一度だけ再同期する。
    setServers(new Map(getAllMCPServerStatuses()));
    return () => removeMCPStatusChangeListener(listener);
  }, []);

  let disconnectedCount = 0;
  let connectingCount = 0;
  let connectedCount = 0;
  for (const status of servers.values()) {
    if (status === MCPServerStatus.DISCONNECTED) disconnectedCount++;
    else if (status === MCPServerStatus.CONNECTING) connectingCount++;
    else if (status === MCPServerStatus.CONNECTED) connectedCount++;
  }

  return {
    totalCount: servers.size,
    disconnectedCount,
    connectingCount,
    connectedCount,
  };
}
