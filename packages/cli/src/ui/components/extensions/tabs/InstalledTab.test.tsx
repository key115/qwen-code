/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { render } from 'ink-testing-library';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import type { Config, Extension } from '@qwen-code/qwen-code-core';
import { InstalledTab } from './InstalledTab.js';
import type { StatusMessage } from '../ExtensionsManagerDialog.js';

// 【補足】このファイルの役割:
// 拡張機能管理ダイアログの Installed タブ（InstalledTab.tsx）の単体テスト。
// Space キーで拡張の有効/無効を切り替えたとき、ExtensionManager が返した警告
// （例: 実行時の再読み込み失敗 extension_runtime_refresh_failed）がステータス行に
// warning として表示され、かつ一覧が再読み込み（refreshCache の 2 回目）されることを検証する。

// 【補足】vi.mock のファクトリーから参照するため vi.hoisted でモックを作る。
// コンポーネントが登録したキーハンドラーを mock.calls から取り出して直接呼ぶ。
const mockUseKeypress = vi.hoisted(() => vi.fn());

vi.mock('../../../hooks/useKeypress.js', () => ({
  useKeypress: mockUseKeypress,
}));

vi.mock('../../../hooks/useTerminalSize.js', () => ({
  useTerminalSize: () => ({ rows: 24, columns: 80 }),
}));

const extension = {
  id: 'demo-id',
  name: 'demo',
  version: '1.0.0',
  path: '/extensions/demo',
  isActive: true,
  mcpServers: {},
  commands: [],
  skills: [],
  agents: [],
  resolvedSettings: [],
  config: {},
  contextFiles: [],
} as unknown as Extension;

// 【補足】InstalledTab が使う ExtensionManager のモック。disableExtension は
// 成功しつつ warnings を 1 件返すように設定し、警告表示の経路を通るようにしている。
function createManager() {
  return {
    refreshCache: vi.fn().mockResolvedValue(undefined),
    getLoadedExtensions: vi.fn(() => [extension]),
    getFavorites: vi.fn(() => []),
    getExtensionScopes: vi.fn(() => ({ demo: 'user' as const })),
    disableExtension: vi.fn().mockResolvedValue({
      warnings: [
        { code: 'extension_runtime_refresh_failed', error: 'refresh failed' },
      ],
    }),
    enableExtension: vi.fn().mockResolvedValue({ warnings: [] }),
  };
}

describe('InstalledTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】手順: 初回読み込み → 有効なキーハンドラーに Space を送る → disableExtension 呼び出し →
  // 一覧の再読み込み（refreshCache 2 回目）→ statuses に警告メッセージが積まれていることを確認。
  it('surfaces activation warnings and reloads the installed list', async () => {
    const manager = createManager();
    const config = {
      getExtensionManager: () => manager,
      getMcpServers: () => ({}),
      getToolRegistry: () => undefined,
    } as unknown as Config;
    const statuses: Array<StatusMessage | null> = [];

    const { lastFrame } = render(
      <InstalledTab
        config={config}
        isActive
        onLockChange={vi.fn()}
        onStatus={(status) => statuses.push(status)}
        extensionsUpdateState={new Map()}
        reloadSignal={0}
      />,
    );

    await waitFor(() => expect(manager.refreshCache).toHaveBeenCalledOnce());
    // refreshCache fires at the start of load(), before items are set; wait for
    // the loaded row to render so the handler grabbed below closes over
    // populated items instead of the initial empty-items render (flaky under
    // parallel load).
    // （訳）refreshCache は load() の冒頭、項目がセットされる前に呼ばれる。そのため、
    // 読み込み済みの行が描画されるまで待ち、下で取得するハンドラーが初回の空一覧ではなく
    // 項目入りの一覧をクロージャで捕まえるようにする（並列実行の負荷下で不安定になるのを防ぐ）。
    // 【補足】React のハンドラーは描画時点の state を閉じ込めるため、古い描画のハンドラーを
    // 呼ぶと「項目が無い」と判断されて Space が何もしない、というテストの揺らぎが起きる。
    await waitFor(() => expect(lastFrame()).toContain('demo'));
    const listHandler = mockUseKeypress.mock.calls
      .filter((call) => call[1]?.isActive === true)
      .at(-1)?.[0] as
      | ((key: { name: string; sequence: string }) => void)
      | undefined;

    await act(async () => {
      listHandler?.({ name: 'space', sequence: ' ' });
    });

    await waitFor(() =>
      expect(manager.disableExtension).toHaveBeenCalledOnce(),
    );
    await waitFor(() => expect(manager.refreshCache).toHaveBeenCalledTimes(2));
    expect(statuses).toContainEqual({
      type: 'warning',
      text: '"demo" changed with warnings: refresh failed',
    });
  });
});
