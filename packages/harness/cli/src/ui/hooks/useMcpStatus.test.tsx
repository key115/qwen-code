/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { act } from 'react';
import { Text } from 'ink';
import { render } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { useMcpStatus } from './useMcpStatus.js';
import { useMcpAuthHeaderNotice } from './useMcpAuthHeaderNotice.js';
import { McpAuthHeaderNotice } from '../components/McpAuthHeaderNotice.js';
import {
  MCPDiscoveryState,
  type Config,
  CoreEvent,
  coreEvents,
} from '@qwen-code/core';

// 【補足】このファイルの役割: useMcpStatus.ts（AppContainer.tsx から呼ばれる）の単体テスト。
// useMcpStatus は McpClientManager から MCP サーバーの検出状態（discoveryState）・
// サーバー数・要認証サーバー数を読み取り、coreEvents の McpClientUpdate イベントで再取得する。
// isMcpReady は「MCP ツールを使える状態か」（サーバー 0 件なら即 true、あれば検出完了で true）。
// 最後のテストは useMcpAuthHeaderNotice・McpAuthHeaderNotice と組み合わせた結合寄りの検証。
describe('useMcpStatus', () => {
  let mockConfig: Config;
  let mockMcpClientManager: {
    getDiscoveryState: Mock<() => MCPDiscoveryState>;
    getMcpServerCount: Mock<() => number>;
    getNeedsAuthServerCount: Mock<() => number>;
  };

  // 【補足】各テスト前に「検出未開始・サーバー 0 件・要認証 0 件」の状態にリセットする。
  // 個々のテストは mockReturnValue で必要な値だけ上書きする。
  beforeEach(() => {
    mockMcpClientManager = {
      getDiscoveryState: vi.fn().mockReturnValue(MCPDiscoveryState.NOT_STARTED),
      getMcpServerCount: vi.fn().mockReturnValue(0),
      getNeedsAuthServerCount: vi.fn().mockReturnValue(0),
    };

    mockConfig = {
      getMcpClientManager: vi.fn().mockReturnValue(mockMcpClientManager),
      waitForMcpInit: vi.fn().mockResolvedValue(undefined),
    } as unknown as Config;
  });

  // 【補足】フックを実際のコンポーネント内で動かし、最新の戻り値を result.current で読めるようにする自作ヘルパー。
  // getter にしているのは、再描画後に参照しても常に最新の hookResult が見えるようにするため。
  const renderMcpStatusHook = async (config: Config) => {
    let hookResult: ReturnType<typeof useMcpStatus>;
    function TestComponent({ config }: { config: Config }) {
      hookResult = useMcpStatus(config);
      return null;
    }
    await render(<TestComponent config={config} />);
    return {
      result: {
        get current() {
          return hookResult;
        },
      },
    };
  };

  // 【補足】MCP サーバーが 0 件なら検出未開始でも isMcpReady=true（待つものが無い）。
  it('should initialize with correct values (no servers)', async () => {
    const { result } = await renderMcpStatusHook(mockConfig);

    expect(result.current.discoveryState).toBe(MCPDiscoveryState.NOT_STARTED);
    expect(result.current.mcpServerCount).toBe(0);
    expect(result.current.needsAuthServerCount).toBe(0);
    expect(result.current.isMcpReady).toBe(true);
  });

  // 【補足】サーバーがあるのに検出未開始なら、まだ準備できていない（false）。
  it('should initialize with correct values (with servers, not started)', async () => {
    mockMcpClientManager.getMcpServerCount.mockReturnValue(1);
    const { result } = await renderMcpStatusHook(mockConfig);

    expect(result.current.isMcpReady).toBe(false);
  });

  it('should not be ready while in progress', async () => {
    mockMcpClientManager.getDiscoveryState.mockReturnValue(
      MCPDiscoveryState.IN_PROGRESS,
    );
    mockMcpClientManager.getMcpServerCount.mockReturnValue(1);
    const { result } = await renderMcpStatusHook(mockConfig);

    expect(result.current.isMcpReady).toBe(false);
  });

  // 【補足】coreEvents（core パッケージ共通のイベントバス）に McpClientUpdate を発行すると、
  // フックが McpClientManager の値を読み直して状態が更新されることを確認する。
  // act() は React の状態更新を同期的に反映させるためのラッパー。
  it('should update state when McpClientUpdate is emitted', async () => {
    mockMcpClientManager.getMcpServerCount.mockReturnValue(1);
    mockMcpClientManager.getNeedsAuthServerCount.mockReturnValue(2);
    mockMcpClientManager.getDiscoveryState.mockReturnValue(
      MCPDiscoveryState.IN_PROGRESS,
    );
    const { result } = await renderMcpStatusHook(mockConfig);

    expect(result.current.isMcpReady).toBe(false);
    expect(result.current.needsAuthServerCount).toBe(2);

    mockMcpClientManager.getDiscoveryState.mockReturnValue(
      MCPDiscoveryState.COMPLETED,
    );
    mockMcpClientManager.getNeedsAuthServerCount.mockReturnValue(1);

    act(() => {
      coreEvents.emit(CoreEvent.McpClientUpdate, {
        sessionId: 'test-session',
        clients: new Map(),
      });
    });

    expect(result.current.discoveryState).toBe(MCPDiscoveryState.COMPLETED);
    expect(result.current.needsAuthServerCount).toBe(1);
    expect(result.current.isMcpReady).toBe(true);
  });

  // 【補足】実際に Ink で描画した端末出力（lastFrame）を見て、要認証件数が 2→1→0 と減るにつれ
  // ヘッダー通知の文言が更新され、最後は通知が消えることを確認する。
  // 'frame-anchor' は「通知が消えても描画自体は行われている」ことを確かめる目印。
  it('updates the current notice frame from 2 to 1 to 0 after MCP events', async () => {
    mockMcpClientManager.getNeedsAuthServerCount.mockReturnValue(2);

    function TestComponent() {
      const { needsAuthServerCount } = useMcpStatus(mockConfig);
      const notice = useMcpAuthHeaderNotice(
        mockConfig,
        true,
        needsAuthServerCount,
      );
      return (
        <>
          <McpAuthHeaderNotice message={notice} />
          <Text>frame-anchor</Text>
        </>
      );
    }

    const { lastFrame, unmount } = await render(<TestComponent />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(lastFrame()).toContain(
      '2 MCP servers need authentication · run /mcp',
    );

    mockMcpClientManager.getNeedsAuthServerCount.mockReturnValue(1);
    await act(async () => {
      coreEvents.emit(CoreEvent.McpClientUpdate, {
        sessionId: 'test-session',
        clients: new Map(),
      });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(lastFrame()).toContain(
        '1 MCP server needs authentication · run /mcp',
      ),
    );

    mockMcpClientManager.getNeedsAuthServerCount.mockReturnValue(0);
    await act(async () => {
      coreEvents.emit(CoreEvent.McpClientUpdate, {
        sessionId: 'test-session',
        clients: new Map(),
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('frame-anchor');
      expect(lastFrame()).not.toContain('needs authentication');
    });
    unmount();
  });
});
