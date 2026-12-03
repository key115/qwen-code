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
import {
  ExtensionUpdateState,
  SettingScope,
  type Config,
  type Extension,
} from '@qwen-code/qwen-code-core';
import type { StatusMessage } from '../ExtensionsManagerDialog.js';
import type { PluginDetailAction } from './PluginDetailView.js';
import { ExtensionActionsView } from './ExtensionActionsView.js';

// 【補足】このファイルの役割:
// インストール済み拡張の詳細画面で各操作（スコープ変更・有効/無効切替・更新・アンインストール）を
// 実行する ExtensionActionsView.tsx の単体テスト。共通の検証観点は次のとおり:
// - 操作が「確定（committed）したが警告あり」の場合は error ではなく warning を表示し、
//   画面を再読み込み（onReload）する
// - 操作そのものが失敗した場合は error を表示し、後続の設定保存や再読み込みを行わない
// 子コンポーネント（PluginDetailView・RadioButtonSelect・UninstallConfirmStep）は
// null を返すモックに置き換え、渡された props のコールバック（onAction / onSelect / onConfirm）を
// mock.calls から取り出して直接呼ぶことでユーザー操作を再現している。

// 【補足】vi.mock のファクトリーから参照するため vi.hoisted でモックを作成する。
const mockPluginDetailView = vi.hoisted(() => vi.fn((_props: unknown) => null));
const mockRadioButtonSelect = vi.hoisted(() =>
  vi.fn((_props: unknown) => null),
);
const mockUninstallConfirmStep = vi.hoisted(() =>
  vi.fn((_props: unknown) => null),
);

vi.mock('../../../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

vi.mock('./PluginDetailView.js', () => ({
  PluginDetailView: mockPluginDetailView,
}));

vi.mock('../../shared/RadioButtonSelect.js', () => ({
  RadioButtonSelect: mockRadioButtonSelect,
}));

vi.mock('../steps/UninstallConfirmStep.js', () => ({
  UninstallConfirmStep: mockUninstallConfirmStep,
}));

// 【補足】モックされた子コンポーネントの props から、テストで呼びたいコールバックだけを
// 型付けして取り出すための最小限のインターフェース。
interface DetailProps {
  onAction: (action: PluginDetailAction) => void;
}

interface SelectProps {
  onSelect: (scope: 'user' | 'project') => void;
}

interface ConfirmProps {
  onConfirm: (extension: Extension) => void;
}

const extension = {
  id: 'demo-id',
  name: 'demo',
  version: '1.0.0',
  path: '/extensions/demo',
  isActive: true,
  installMetadata: { type: 'git', source: 'owner/demo' },
  mcpServers: {},
  commands: [],
  skills: [],
  agents: [],
  resolvedSettings: [],
  config: {},
  contextFiles: [],
} as unknown as Extension;

// 【補足】ExtensionManager のモック。既定ではすべての変更系操作が警告なし（warnings: []）で
// 成功する。各テストで mockResolvedValueOnce / mockRejectedValueOnce を使い、
// 1 回だけ警告付き成功や失敗を返すよう上書きする。
function createManager() {
  return {
    isFavorite: vi.fn(() => false),
    getExtensionScope: vi.fn(() => 'user' as const),
    setExtensionActivationScope: vi.fn().mockResolvedValue({ warnings: [] }),
    setExtensionScope: vi.fn(),
    disableExtension: vi.fn().mockResolvedValue({ warnings: [] }),
    enableExtension: vi.fn().mockResolvedValue({ warnings: [] }),
    checkForExtensionUpdate: vi
      .fn()
      .mockResolvedValue(ExtensionUpdateState.UPDATE_AVAILABLE),
    updateExtension: vi.fn().mockResolvedValue({ warnings: [] }),
    uninstallExtension: vi.fn().mockResolvedValue({ warnings: [] }),
  };
}

// 【補足】ExtensionActionsView を描画し、検証用に onReload / onExit のモックを返すヘルパー。
function renderView(
  manager: ReturnType<typeof createManager>,
  onStatus: (status: StatusMessage | null) => void,
  onReload = vi.fn(),
  onExit = vi.fn(),
) {
  const config = {
    getExtensionManager: () => manager,
  } as unknown as Config;
  render(
    <ExtensionActionsView
      config={config}
      extension={extension}
      isActive
      onStatus={onStatus}
      onReload={onReload}
      onExit={onExit}
    />,
  );
  return { onReload, onExit };
}

// 【補足】詳細画面で「change-scope」操作を実行してスコープ選択画面を開き、
// そこで描画された RadioButtonSelect の props（onSelect を含む）を返す。
async function openScopeSelect(): Promise<SelectProps> {
  const detail = mockPluginDetailView.mock.calls.at(-1)?.[0] as
    | DetailProps
    | undefined;
  await act(async () => {
    detail?.onAction('change-scope');
  });
  return mockRadioButtonSelect.mock.calls.at(-1)?.[0] as unknown as SelectProps;
}

describe('ExtensionActionsView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】スコープを project に変更すると、まず setExtensionActivationScope() で
  // 有効化範囲（ワークスペース単位）を一括（アトミック）に変更し、その後で表示用の
  // スコープ設定 setExtensionScope('demo', 'project') を保存すること。
  // 変更が警告付きで確定した場合は warning を表示して onReload することも確認する。
  it('commits a scope change atomically and surfaces committed warnings', async () => {
    const manager = createManager();
    manager.setExtensionActivationScope.mockResolvedValueOnce({
      warnings: [
        { code: 'extension_runtime_refresh_failed', error: 'refresh failed' },
      ],
    });
    const statuses: Array<StatusMessage | null> = [];
    const { onReload } = renderView(manager, (status) => statuses.push(status));
    const select = await openScopeSelect();

    await act(async () => {
      select.onSelect('project');
    });

    await waitFor(() =>
      expect(manager.setExtensionActivationScope).toHaveBeenCalledWith(
        'demo-id',
        { scope: 'workspace', workspacePath: process.cwd() },
      ),
    );
    expect(manager.setExtensionScope).toHaveBeenCalledWith('demo', 'project');
    expect(onReload).toHaveBeenCalledOnce();
    expect(statuses).toContainEqual({
      type: 'warning',
      text: 'Set "demo" scope with warnings: refresh failed',
    });
  });

  // 【補足】有効化範囲の変更自体が失敗（reject）した場合は error を表示し、
  // スコープ設定の保存も再読み込みも行わないこと。保存してしまうと、実際の有効化状態と
  // 画面上のスコープ表示が食い違ってしまう。
  it('does not update scope preferences when the atomic mutation fails', async () => {
    const manager = createManager();
    manager.setExtensionActivationScope.mockRejectedValueOnce(
      new Error('scope failed'),
    );
    const statuses: Array<StatusMessage | null> = [];
    const { onReload } = renderView(manager, (status) => statuses.push(status));
    const select = await openScopeSelect();

    await act(async () => {
      select.onSelect('project');
    });

    await waitFor(() =>
      expect(statuses).toContainEqual({
        type: 'error',
        text: 'scope failed',
      }),
    );
    expect(manager.setExtensionScope).not.toHaveBeenCalled();
    expect(onReload).not.toHaveBeenCalled();
  });

  // 【補足】有効化範囲の変更は成功（確定）したが、その後のスコープ設定の保存だけが失敗した場合、
  // 変更は既に反映済みなので warning を出しつつ再読み込みすること。
  it('reloads committed scope changes when saving the preference fails', async () => {
    const manager = createManager();
    manager.setExtensionActivationScope.mockResolvedValueOnce({});
    manager.setExtensionScope.mockImplementationOnce(() => {
      throw new Error('preference denied');
    });
    const statuses: Array<StatusMessage | null> = [];
    const { onReload } = renderView(manager, (status) => statuses.push(status));
    const select = await openScopeSelect();

    await act(async () => {
      select.onSelect('project');
    });

    await waitFor(() => expect(onReload).toHaveBeenCalledOnce());
    expect(statuses).toContainEqual({
      type: 'warning',
      text: 'Set "demo" scope with warnings: preference denied',
    });
  });

  // 【補足】有効な拡張に 'toggle' 操作を行うと、現在のスコープ（User）で disableExtension が呼ばれ、
  // 返された警告が warning として表示され、画面が再読み込みされること。
  it('surfaces committed activation warnings and reloads the view', async () => {
    const manager = createManager();
    manager.disableExtension.mockResolvedValueOnce({
      warnings: [
        { code: 'extension_runtime_refresh_failed', error: 'refresh failed' },
      ],
    });
    const statuses: Array<StatusMessage | null> = [];
    const { onReload } = renderView(manager, (status) => statuses.push(status));
    const detail = mockPluginDetailView.mock.calls.at(-1)?.[0] as
      | DetailProps
      | undefined;

    await act(async () => {
      await detail?.onAction('toggle');
    });

    expect(manager.disableExtension).toHaveBeenCalledWith(
      'demo',
      SettingScope.User,
    );
    expect(onReload).toHaveBeenCalledOnce();
    expect(statuses).toContainEqual({
      type: 'warning',
      text: '"demo" changed with warnings: refresh failed',
    });
  });

  // 【補足】更新（'update'）が警告付きで成功した場合は、警告コード（例:
  // extension_settings_legacy_sync_failed = 旧形式設定の同期失敗）とエラー内容を含む
  // 更新専用の文言で warning を表示し、再読み込みすること。
  it('surfaces update warnings distinctly and reloads the view', async () => {
    const manager = createManager();
    manager.updateExtension.mockResolvedValueOnce({
      warnings: [
        {
          code: 'extension_settings_legacy_sync_failed',
          error: 'keychain unavailable',
        },
      ],
    });
    const statuses: Array<StatusMessage | null> = [];
    const { onReload } = renderView(manager, (status) => statuses.push(status));
    const detail = mockPluginDetailView.mock.calls.at(-1)?.[0] as
      | DetailProps
      | undefined;

    await act(async () => {
      await detail?.onAction('update');
    });

    expect(onReload).toHaveBeenCalledOnce();
    expect(statuses).toContainEqual({
      type: 'warning',
      text: 'Updated "demo" with warnings: extension_settings_legacy_sync_failed: keychain unavailable.',
    });
  });

  // 【補足】'uninstall' → 確認画面で onConfirm、の流れでアンインストールし、
  // 警告付き成功なら warning を表示したうえで、再読み込み（onReload）と
  // 詳細画面からの退出（onExit）を両方行うこと。拡張はもう存在しないので詳細画面に留まれない。
  // uninstallExtension の第 2 引数 false は isUpdate（更新に伴う一時的なアンインストールか）で、
  // ここでは通常のアンインストールなので false。
  it('surfaces committed uninstall warnings and reloads before exiting', async () => {
    const manager = createManager();
    manager.uninstallExtension.mockResolvedValueOnce({
      warnings: [
        { code: 'extension_runtime_refresh_failed', error: 'refresh failed' },
      ],
    });
    const statuses: Array<StatusMessage | null> = [];
    const { onReload, onExit } = renderView(manager, (status) =>
      statuses.push(status),
    );
    const detail = mockPluginDetailView.mock.calls.at(-1)?.[0] as
      | DetailProps
      | undefined;
    await act(async () => {
      detail?.onAction('uninstall');
    });
    const confirm = mockUninstallConfirmStep.mock.calls.at(-1)?.[0] as
      | ConfirmProps
      | undefined;

    await act(async () => {
      await confirm?.onConfirm(extension);
    });

    expect(manager.uninstallExtension).toHaveBeenCalledWith('demo', false);
    expect(onReload).toHaveBeenCalledOnce();
    expect(onExit).toHaveBeenCalledOnce();
    expect(statuses).toContainEqual({
      type: 'warning',
      text: 'Uninstalled "demo" with warnings: refresh failed',
    });
  });
});
