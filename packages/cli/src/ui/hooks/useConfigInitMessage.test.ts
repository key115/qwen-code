/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { MCPServerStatus, type McpClient } from '@qwen-code/qwen-code-core';
import { appEvents } from '../../utils/events.js';
import { useConfigInitMessage } from './useConfigInitMessage.js';

// 【補足】このファイルの役割: useConfigInitMessage フック（./useConfigInitMessage.ts）の単体テスト。
// このフックは components/Footer.tsx から呼ばれ、起動中のフッターに表示する文言
// （"Initializing..." や "Connecting to MCP servers... (接続済み数/総数)"）を返す。
// MCP クライアントの状態変化は appEvents の 'mcp-client-update' イベントで通知されるので、
// テストではそのイベントを直接 emit して表示文言の変化を確認する。

// 【補足】指定した接続状態を返すだけの最小限の McpClient スタブを作るヘルパー。
function makeClient(status: MCPServerStatus): McpClient {
  return { getStatus: () => status } as unknown as McpClient;
}

describe('useConfigInitMessage', () => {
  // 【補足】appEvents はモジュール共有のイベントエミッターなので、テスト間でリスナーが
  // 残らないよう毎回すべて解除する。
  afterEach(() => {
    appEvents.removeAllListeners('mcp-client-update');
  });

  it('returns null once config is initialized', () => {
    const { result } = renderHook(() => useConfigInitMessage(true));
    expect(result.current).toBeNull();
  });

  it('defaults to "Initializing..." while config is still initializing', () => {
    const { result } = renderHook(() => useConfigInitMessage(false));
    expect(result.current).toBe('Initializing...');
  });

  // 【補足】CONNECTED のクライアント数 / 全クライアント数 が進捗として表示されることを確認する。
  it('reports connection progress as MCP clients connect', () => {
    const { result } = renderHook(() => useConfigInitMessage(false));

    const clients = new Map<string, McpClient>([
      ['a', makeClient(MCPServerStatus.CONNECTED)],
      ['b', makeClient(MCPServerStatus.DISCONNECTED)],
      ['c', makeClient(MCPServerStatus.DISCONNECTED)],
    ]);

    act(() => {
      appEvents.emit('mcp-client-update', clients);
    });
    expect(result.current).toBe('Connecting to MCP servers... (1/3)');

    clients.set('b', makeClient(MCPServerStatus.CONNECTED));
    act(() => {
      appEvents.emit('mcp-client-update', clients);
    });
    expect(result.current).toBe('Connecting to MCP servers... (2/3)');
  });

  // 【補足】クライアントが 0 件になったら "(0/0)" ではなく "Initializing..." に戻ること。
  it('falls back to "Initializing..." when the clients map is empty', () => {
    const { result } = renderHook(() => useConfigInitMessage(false));

    act(() => {
      appEvents.emit(
        'mcp-client-update',
        new Map<string, McpClient>([
          ['a', makeClient(MCPServerStatus.CONNECTED)],
        ]),
      );
    });
    expect(result.current).toBe('Connecting to MCP servers... (1/1)');

    act(() => {
      appEvents.emit('mcp-client-update', new Map<string, McpClient>());
    });
    expect(result.current).toBe('Initializing...');
  });

  it('flips to null as soon as config finishes initializing', () => {
    const { result, rerender } = renderHook(
      ({ initialized }: { initialized: boolean }) =>
        useConfigInitMessage(initialized),
      { initialProps: { initialized: false } },
    );

    act(() => {
      appEvents.emit(
        'mcp-client-update',
        new Map<string, McpClient>([
          ['a', makeClient(MCPServerStatus.CONNECTED)],
        ]),
      );
    });
    expect(result.current).toBe('Connecting to MCP servers... (1/1)');

    rerender({ initialized: true });
    expect(result.current).toBeNull();
  });

  // 【補足】以下 2 件はリスナーのリーク防止の検証。アンマウント時や初期化完了時に
  // 購読を解除しないと、不要になったコールバックがイベントのたびに呼ばれ続ける。
  it('unsubscribes from mcp-client-update on unmount', () => {
    const { unmount } = renderHook(() => useConfigInitMessage(false));
    expect(appEvents.listenerCount('mcp-client-update')).toBe(1);
    unmount();
    expect(appEvents.listenerCount('mcp-client-update')).toBe(0);
  });

  it('unsubscribes when config transitions to initialized', () => {
    const { rerender } = renderHook(
      ({ initialized }: { initialized: boolean }) =>
        useConfigInitMessage(initialized),
      { initialProps: { initialized: false } },
    );
    expect(appEvents.listenerCount('mcp-client-update')).toBe(1);

    rerender({ initialized: true });
    expect(appEvents.listenerCount('mcp-client-update')).toBe(0);
  });
});
