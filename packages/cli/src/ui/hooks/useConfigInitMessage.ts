/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動直後、設定（Config）の初期化と MCP サーバー接続が終わるまでの間、
// フッターや入力欄に出す進捗メッセージ（"Initializing..." / "Connecting to MCP servers... (n/m)"）を返すフック。
// 主な呼び出し元: ui/components/Footer.tsx、ui/components/Composer.tsx。
// MCP クライアントの状態変化は appEvents（utils/events.ts のアプリ全体イベントバス）の
// 'mcp-client-update' イベントで通知される。
import { useEffect, useState } from 'react';
import { appEvents } from '../../utils/events.js';
import type { McpClient } from '@qwen-code/qwen-code-core/tools/mcp-client.js';
import { MCPServerStatus } from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import { t } from '../../i18n/index.js';

// Tracks MCP connection progress. Returns the current status string while
// config is initializing, or `null` once complete so callers can fall
// through to their default content.
//
// 日本語
// MCP 接続の進捗を追跡する。設定の初期化中は現在の状態を表す文字列を返し、
// 完了後は `null` を返すので、呼び出し側は通常の表示内容にフォールバックできる。
export function useConfigInitMessage(
  isConfigInitialized: boolean,
): string | null {
  const [message, setMessage] = useState<string>(() => t('Initializing...'));

  useEffect(() => {
    if (isConfigInitialized) {
      return;
    }

    // 【補足】MCP クライアントの一覧（サーバー名 → McpClient）を受け取り、
    // CONNECTED 状態の数を数えて「接続済み/全体」の形でメッセージを更新するイベントハンドラ。
    const onChange = (clients?: Map<string, McpClient>) => {
      if (!clients || clients.size === 0) {
        setMessage(t('Initializing...'));
        return;
      }
      let connected = 0;
      for (const client of clients.values()) {
        if (client.getStatus() === MCPServerStatus.CONNECTED) {
          connected++;
        }
      }
      setMessage(
        t('Connecting to MCP servers... ({{connected}}/{{total}})', {
          connected: String(connected),
          total: String(clients.size),
        }),
      );
    };

    // 【補足】useEffect が返す関数はクリーンアップ。初期化完了やアンマウント時にリスナーを外し、
    // メモリリークや破棄済みコンポーネントへの setState を防ぐ。
    appEvents.on('mcp-client-update', onChange);
    return () => {
      appEvents.off('mcp-client-update', onChange);
    };
  }, [isConfigInitialized]);

  // Gating on isConfigInitialized (rather than clearing state from the effect)
  // ensures the first render that flips to initialized returns null without
  // a transient frame still showing the old message.
  //
  // 日本語
  // effect の中で状態をクリアするのではなく isConfigInitialized で分岐することで、
  // 初期化済みに切り替わった最初のレンダリングで確実に null を返し、古いメッセージが一瞬残るフレームを出さない。
  return isConfigInitialized ? null : message;
}
