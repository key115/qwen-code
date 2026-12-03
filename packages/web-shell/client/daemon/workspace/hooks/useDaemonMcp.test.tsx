/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: useDaemonMcp.ts（MCP = Model Context Protocol: 外部ツール/リソースを
// エージェントに提供する仕組み、のサーバー状態取得・設定変更・有効/無効切り替えをまとめた React フック）の単体テスト。
// データ読み込み部分（useDaemonResource）やイベント購読はモックで無効化し、
// フックが返す操作関数（api）の性質だけを検証する:
//   1. 再レンダーしても操作関数の参照が変わらないこと（useMemo/useCallback の安定性）
//   2. 設定スコープ判定で、プロトタイプ由来のプロパティ（constructor 等）を誤検出しないこと

// 【補足】vi.mock() のファクトリから参照するモックを vi.hoisted() で先に作る。
//   - workspace / workspaceClient: 別ワークスペース用クライアント（client.workspaceByCwd() の戻り値）のモック
//   - actions: Provider ワークスペース用操作群のモック
//   - client.setUserMcpServerEnabled: user スコープ（全ワークスペース共通）の設定を書き換える API
//   - resource: useDaemonResource の戻り値を固定するためのダミー
const { actions, client, resource, workspaceClient } = vi.hoisted(() => {
  const workspace = {
    runtimeMcp: vi.fn(),
    ensureRuntime: vi.fn(),
    runtimeStatus: vi.fn(),
    mcpConfig: vi.fn(),
    reloadRuntimeMcp: vi.fn(),
    runtimeMcpTools: vi.fn(),
    runtimeMcpResources: vi.fn(),
    restartRuntimeMcpServer: vi.fn(),
    manageRuntimeMcpServer: vi.fn(),
    setMcpServer: vi.fn(),
    removeMcpServer: vi.fn(),
    setMcpServerEnabled: vi.fn(),
  };
  return {
    actions: {
      loadMcpStatus: vi.fn(),
      ensureRuntime: vi.fn(),
      loadMcpConfig: vi.fn(),
      initializeMcp: vi.fn(),
      reloadMcp: vi.fn(),
      loadMcpTools: vi.fn(),
      loadMcpResources: vi.fn(),
      restartMcpServer: vi.fn(),
      manageMcpServer: vi.fn(),
      addRuntimeMcpServer: vi.fn(),
      removeRuntimeMcpServer: vi.fn(),
      setMcpServer: vi.fn(),
      removeMcpServer: vi.fn(),
      setMcpServerEnabled: vi.fn(),
    },
    client: {
      workspaceByCwd: vi.fn(() => workspace),
      setUserMcpServerEnabled: vi.fn(),
    },
    resource: {
      data: undefined,
      loading: false,
      error: undefined,
      reload: vi.fn(),
    },
    workspaceClient: workspace,
  };
});

// 【補足】フックが依存するモジュールを差し替える。Provider は固定値を返し、
// イベント購読（useDaemonWorkspaceEventSignals / useWorkspaceEventReload）は何もしないようにし、
// useDaemonResource は上の resource を返すだけにする。これで検証対象を操作関数に絞っている。
vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspace: () => ({
    actions,
    client,
    workspaceCwd: '/workspace',
  }),
}));
vi.mock('../../session/DaemonSessionProvider.js', () => ({
  useDaemonWorkspaceEventSignals: () => undefined,
}));
vi.mock('./useDaemonResource.js', () => ({
  useDaemonResource: () => resource,
}));
vi.mock('./useWorkspaceEventReload.js', () => ({
  useWorkspaceEventReload: () => undefined,
}));

// 【補足】モック登録後に動的 import でテスト対象を読み込む。
const { useDaemonMcp } = await import('./useDaemonMcp.js');

describe('useDaemonMcp', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】同じ条件で 2 回描画し、initialize などの関数が同一参照（toBe）であることを検証する。
  // 参照が毎回変わると、これらを useEffect の依存配列に入れている画面側で effect が毎回再実行され、
  // 無限ループや不要なリクエストの原因になる。
  it('keeps action identities stable across renders', async () => {
    let current: ReturnType<typeof useDaemonMcp> | undefined;
    function TestComponent() {
      current = useDaemonMcp({ autoLoad: false });
      return null;
    }
    await act(async () => root.render((<TestComponent />) as ReactNode));
    const first = current;
    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(current?.initialize).toBe(first?.initialize);
    expect(current?.reloadConfig).toBe(first?.reloadConfig);
    expect(current?.reload).toBe(first?.reload);
    expect(current?.loadTools).toBe(first?.loadTools);
  });

  // 【補足】サーバー名が 'constructor' の場合の回帰テスト。JavaScript のオブジェクトは
  // プロトタイプから constructor を継承しているので、`name in obj` で判定すると workspace 設定（{}）にも
  // 「ある」と誤判定してしまう。実装は Object.hasOwn()（自身のプロパティだけを見る）を使うため、
  // user 設定にだけ存在する → user スコープ（client.setUserMcpServerEnabled）で無効化される、が期待値。
  // workspaceCwd を明示指定しているので、操作は workspaceByCwd() のクライアント経由の分岐を通る。
  it('uses own properties when selecting a config scope', async () => {
    workspaceClient.mcpConfig.mockResolvedValue({
      user: { constructor: { command: 'user-server' } },
      workspace: {},
    });
    client.setUserMcpServerEnabled.mockResolvedValue({ changed: true });
    let current: ReturnType<typeof useDaemonMcp> | undefined;
    function TestComponent() {
      current = useDaemonMcp({
        autoLoad: false,
        workspaceCwd: '/workspace',
      });
      return null;
    }
    await act(async () => root.render((<TestComponent />) as ReactNode));
    await current?.manageServer('constructor', 'disable');

    expect(client.setUserMcpServerEnabled).toHaveBeenCalledWith(
      'constructor',
      false,
    );
    expect(workspaceClient.setMcpServerEnabled).not.toHaveBeenCalled();
  });
});
