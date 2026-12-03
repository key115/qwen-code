/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import type { EventEmitter } from 'node:events';
import {
  CoreEvent,
  coreEvents,
  type McpClient,
  MCPServerStatus,
} from '@qwen-code/core';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { renderHookWithProviders } from '../../test-utils/render.js';
import { useResumeStatus } from './useResumeStatus.js';
import { createMockSettings } from '../../test-utils/settings.js';

// 【補足】このファイルの役割: useResumeStatus.ts の単体テスト。
// useResumeStatus は StatusRow.tsx から呼ばれ、セッション再開中のステータス文言
// （例: "Resuming session... (Connecting to MCP servers... (1/5) - Waiting for: ...)"）を返す。
// MCP サーバーの接続進捗は coreEvents の McpClientUpdate イベントで受け取る。

describe('useResumeStatus', () => {
  let listener: ((clients?: Map<string, McpClient>) => void) | undefined;
  let onSpy: MockInstance<EventEmitter['on']>;
  let offSpy: MockInstance<EventEmitter['off']>;

  // 【補足】coreEvents.on/off をスパイして本物の購読を止め、McpClientUpdate 用に登録されたリスナーを
  // 変数 listener に捕まえる。テストは listener(...) を直接呼んで MCP 状態の更新を再現する。
  // MockInstance<EventEmitter['on']> は「EventEmitter の on メソッドと同じシグネチャのスパイ」という型指定。
  beforeEach(() => {
    listener = undefined;
    onSpy = vi
      .spyOn(coreEvents as EventEmitter, 'on')
      .mockImplementation((event, eventListener) => {
        if (event === CoreEvent.McpClientUpdate) {
          listener = eventListener as (
            clients?: Map<string, McpClient>,
          ) => void;
        }
        return coreEvents;
      });
    offSpy = vi
      .spyOn(coreEvents as EventEmitter, 'off')
      .mockImplementation(() => coreEvents);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】active=false の間はイベントを購読せず、true で購読、false に戻ると購読解除すること。
  // 再開中以外に無駄なイベント処理・再描画をしないため。文言自体は常に "Resuming session..." を返す。
  it('subscribes only while resume status is active', async () => {
    const { result, rerender, unmount } = await renderHookWithProviders(
      ({ active }: { active: boolean }) => useResumeStatus(active),
      { initialProps: { active: false } },
    );

    expect(result.current).toBe('Resuming session...');
    expect(onSpy).not.toHaveBeenCalledWith(
      CoreEvent.McpClientUpdate,
      expect.any(Function),
    );

    rerender({ active: true });
    expect(onSpy).toHaveBeenCalledWith(
      CoreEvent.McpClientUpdate,
      expect.any(Function),
    );

    rerender({ active: false });
    expect(offSpy).toHaveBeenCalledWith(
      CoreEvent.McpClientUpdate,
      expect.any(Function),
    );
    expect(result.current).toBe('Resuming session...');
    unmount();
  });

  // 【補足】接続済み数/総数を表示し、待機中のサーバー名は最大 3 件まで列挙して残りは "+1 more" にまとめること。
  // 全サーバー接続済みになれば待機リストは消える。
  it('reports MCP progress and limits the waiting-server list', async () => {
    const { result, unmount } = await renderHookWithProviders(
      () => useResumeStatus(true),
    );
    const connected = {
      getStatus: () => MCPServerStatus.CONNECTED,
    } as McpClient;
    const connecting = {
      getStatus: () => MCPServerStatus.CONNECTING,
    } as McpClient;

    act(() => {
      listener?.(
        new Map([
          ['connected', connected],
          ['alpha', connecting],
          ['beta', connecting],
          ['gamma', connecting],
          ['delta', connecting],
        ]),
      );
    });

    expect(result.current).toBe(
      'Resuming session... (Connecting to MCP servers... (1/5) - Waiting for: alpha, beta, gamma, +1 more)',
    );

    act(() => {
      listener?.(new Map([['connected', connected]]));
    });
    expect(result.current).toBe(
      'Resuming session... (Connecting to MCP servers... (1/1))',
    );
    unmount();
  });

  // 【補足】UI 言語を中国語（zh-CN）にした場合、文言は翻訳されるが、サーバー名や件数はそのまま埋め込まれること（i18n の確認）。
  it('localizes resume and MCP progress while preserving server names and counters', async () => {
    const settings = createMockSettings({
      user: {
        path: '/read-only/settings.json',
        settings: { ui: { language: 'zh-CN' } },
        originalSettings: { ui: { language: 'zh-CN' } },
        readOnly: true,
      },
    });
    const { result, unmount } = await renderHookWithProviders(
      () => useResumeStatus(true),
      { settings },
    );
    const connected = {
      getStatus: () => MCPServerStatus.CONNECTED,
    } as McpClient;
    const connecting = {
      getStatus: () => MCPServerStatus.CONNECTING,
    } as McpClient;

    act(() => {
      listener?.(
        new Map([
          ['connected', connected],
          ['alpha', connecting],
          ['beta', connecting],
          ['gamma', connecting],
          ['delta', connecting],
        ]),
      );
    });

    expect(result.current).toBe(
      '正在恢复会话...（正在连接 MCP 服务器...（1/5）；等待：alpha, beta, gamma，另有 1 个）',
    );
    unmount();
  });

  // 【補足】McpClientManager は同じ Map オブジェクトを中身だけ変えて再送することがある。
  // React は参照が同じだと変化なしとみなしがちなので、同一 Map でも状態を再計算して表示が更新されることを確認する。
  it('updates progress when the manager mutates and re-emits the same client map', async () => {
    const { result, unmount } = await renderHookWithProviders(
      () => useResumeStatus(true),
    );
    let status = MCPServerStatus.CONNECTING;
    const client = {
      getStatus: () => status,
    } as McpClient;
    const clients = new Map([['shared-client', client]]);

    act(() => listener?.(clients));
    expect(result.current).toBe(
      'Resuming session... (Connecting to MCP servers... (0/1) - Waiting for: shared-client)',
    );

    status = MCPServerStatus.CONNECTED;
    act(() => listener?.(clients));
    expect(result.current).toBe(
      'Resuming session... (Connecting to MCP servers... (1/1))',
    );
    unmount();
  });
});
