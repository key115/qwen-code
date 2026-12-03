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
import type { Config, DiscoveredPlugin } from '@qwen-code/qwen-code-core';
import type { Key } from '../../../hooks/useKeypress.js';
import { DiscoverTab } from './DiscoverTab.js';

// 【補足】このファイルの役割:
// 拡張機能管理ダイアログの Discover タブ（DiscoverTab.tsx）のうち、
// 「プラグインを選んでプロジェクトスコープでインストールする」処理の単体テスト。
// 画面描画の細部ではなく、ExtensionManager.installExtension() に正しい引数
// （ワークスペース単位の初期有効化）が渡ることと、インストール後のスコープ記録
// （setExtensionScope）に失敗しても「失敗」ではなく「警告付き成功」として扱うことを検証する。
// キー入力・ラジオボタン・インストール元解析をモック化し、コールバックを直接呼んで操作する。

// 【補足】vi.hoisted() で作ったモックは、ファイル先頭へ巻き上げられる vi.mock() の
// ファクトリーからも参照できる（通常の const だと初期化前参照になってしまう）。
// - mockUseKeypress: コンポーネントが登録したキーハンドラーを mock.calls から取り出すため
// - mockRadioButtonSelect: 描画せず null を返し、渡された props（onSelect）を取り出すため
// - mockParseInstallSource: インストール元文字列をそのまま git メタデータに変換する簡易版
const mockUseKeypress = vi.hoisted(() => vi.fn());
const mockRadioButtonSelect = vi.hoisted(() =>
  vi.fn((_props: unknown) => null),
);
const mockParseInstallSource = vi.hoisted(() =>
  vi.fn(async (source: string) => ({ type: 'git' as const, source })),
);

vi.mock('../../../hooks/useKeypress.js', () => ({
  useKeypress: mockUseKeypress,
}));

vi.mock('../../../hooks/useTerminalSize.js', () => ({
  useTerminalSize: () => ({ columns: 100, rows: 40 }),
}));

vi.mock('../../shared/RadioButtonSelect.js', () => ({
  RadioButtonSelect: mockRadioButtonSelect,
}));

// 【補足】core パッケージは本物を使いつつ、parseInstallSource だけを差し替える部分モック。
// 本物はネットワークやファイルシステムを見てインストール元を判定するため。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return { ...actual, parseInstallSource: mockParseInstallSource };
});

interface SelectProps<T> {
  onSelect: (value: T) => void;
}

// 【補足】useKeypress の呼び出し履歴から、isActive: true で登録された最新のキーハンドラーを返す。
// コンポーネントは画面（一覧/詳細）ごとに複数の useKeypress を持ち、有効なのは 1 つだけなので、
// 「今キー入力を受け付けているハンドラー」を探して直接呼び出すために使う。
function activeKeypress(): (key: Key) => void {
  const call = mockUseKeypress.mock.calls.findLast(
    (args) => (args[1] as { isActive: boolean }).isActive,
  );
  return call?.[0] as (key: Key) => void;
}

describe('DiscoverTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】手順:
  // 1. discoverPlugins() の完了を待つ（一覧に demo が載る）
  // 2. 一覧で Enter（return）→ 詳細画面へ
  // 3. 詳細画面のラジオボタンで 'project'（プロジェクトスコープ）を選択
  // 4. installExtension() の第 6 引数が { scope: 'workspace', workspacePath: cwd } であること、
  //    setExtensionScope('demo', 'project') でスコープが記録されること、onInstalled が 1 回呼ばれることを確認
  // プロジェクト向けにインストールしたのにユーザー全体で有効化されると、他のプロジェクトにも
  // 影響が出てしまうため、この引数の検証が重要。
  it('installs the selected extension with workspace activation', async () => {
    const plugin = {
      name: 'demo',
      marketplaceName: 'market',
      installSource: 'owner/demo',
      installed: false,
    } as DiscoveredPlugin;
    const manager = {
      discoverPlugins: vi.fn().mockResolvedValue([plugin]),
      installExtension: vi.fn().mockResolvedValue({ name: 'demo' }),
      setExtensionScope: vi.fn(),
    };
    const config = {
      getExtensionManager: () => manager,
    } as unknown as Config;
    const onInstalled = vi.fn();

    render(
      <DiscoverTab
        config={config}
        isActive
        onLockChange={vi.fn()}
        onStatus={vi.fn()}
        onInstalled={onInstalled}
        reloadSignal={0}
      />,
    );
    await waitFor(() => expect(manager.discoverPlugins).toHaveBeenCalled());

    await act(async () => {
      activeKeypress()({ name: 'return' } as Key);
    });
    const detailSelect = mockRadioButtonSelect.mock.calls.at(-1)?.[0] as
      | SelectProps<'project'>
      | undefined;
    await act(async () => {
      detailSelect?.onSelect('project');
    });

    await waitFor(() => expect(manager.installExtension).toHaveBeenCalled());
    expect(manager.installExtension).toHaveBeenCalledWith(
      { type: 'git', source: 'owner/demo' },
      undefined,
      undefined,
      process.cwd(),
      undefined,
      { scope: 'workspace', workspacePath: process.cwd() },
    );
    expect(manager.setExtensionScope).toHaveBeenCalledWith('demo', 'project');
    expect(onInstalled).toHaveBeenCalledOnce();
  });

  // 【補足】インストール自体は成功し、その後のスコープ設定の保存（setExtensionScope）だけが
  // 例外を投げた場合、エラーではなく warning のステータスとして
  // 「Installed 1 extension(s) with warnings: ...」が表示されること。
  // 拡張は既にディスクに入っているので、失敗扱いにすると紛らわしい再試行を促してしまう。
  it('surfaces a warning when saving scope preference fails after install', async () => {
    const plugin = {
      name: 'demo',
      marketplaceName: 'market',
      installSource: 'owner/demo',
      installed: false,
    } as DiscoveredPlugin;
    const manager = {
      discoverPlugins: vi.fn().mockResolvedValue([plugin]),
      installExtension: vi.fn().mockResolvedValue({ name: 'demo' }),
      setExtensionScope: vi.fn(() => {
        throw new Error('preference denied');
      }),
    };
    const onStatus = vi.fn();
    render(
      <DiscoverTab
        config={{ getExtensionManager: () => manager } as unknown as Config}
        isActive
        onLockChange={vi.fn()}
        onStatus={onStatus}
        onInstalled={vi.fn()}
        reloadSignal={0}
      />,
    );
    await waitFor(() => expect(manager.discoverPlugins).toHaveBeenCalled());
    await act(async () => {
      activeKeypress()({ name: 'return' } as Key);
    });
    const detailSelect = mockRadioButtonSelect.mock.calls.at(-1)?.[0] as
      | SelectProps<'project'>
      | undefined;

    await act(async () => {
      detailSelect?.onSelect('project');
    });

    await waitFor(() =>
      expect(onStatus).toHaveBeenCalledWith({
        type: 'warning',
        text: 'Installed 1 extension(s) with warnings: demo: preference denied',
      }),
    );
  });
});
