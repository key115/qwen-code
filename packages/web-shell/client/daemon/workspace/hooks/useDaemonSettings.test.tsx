// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: useDaemonSettings.ts（設定項目の一覧読み込みと値の書き込みを行う React フック）の
// 単体テスト。別ワークスペース（workspaceCwd 指定）を対象にしたときの呼び出し先の振り分けを検証する:
//   - 読み込みと workspace スコープの書き込み → client.workspaceByCwd() が返すワークスペース専用クライアント
//   - user スコープ（全ワークスペース共通のユーザー設定）の書き込み → Provider の actions（プライマリ側）
// 振り分けを誤ると、別ワークスペースを開いているのにプライマリワークスペースの設定を書き換えてしまう。

// 【補足】React に「act() で囲むテスト環境」だと伝えるフラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】vi.mock() のファクトリから参照するモックを vi.hoisted() で先に作る。
//   - actions: Provider（プライマリワークスペース）用操作のモック
//   - scopedHandle: workspaceByCwd() が返す別ワークスペース用クライアントのモック
const actions = vi.hoisted(() => ({
  loadSettingsStatus: vi.fn(),
  setWorkspaceSetting: vi.fn(),
}));
const scopedHandle = vi.hoisted(() => ({
  workspaceSettings: vi.fn(),
  setWorkspaceSetting: vi.fn(),
}));
const client = vi.hoisted(() => ({
  workspaceByCwd: vi.fn(() => scopedHandle),
}));

vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspace: () => ({ actions, client }),
}));
vi.mock('../../session/DaemonSessionProvider.js', () => ({
  useDaemonWorkspaceEventSignals: () => undefined,
}));

// 【補足】モック登録後に動的 import でテスト対象を読み込む。
const { useDaemonSettings } = await import('./useDaemonSettings.js');

// 【補足】各テスト前にモックの呼び出し履歴を消す（mockResolvedValue 等の設定は残る clearAllMocks）。
beforeEach(() => {
  vi.clearAllMocks();
});

describe('useDaemonSettings', () => {
  // 【補足】/secondary を対象に autoLoad で描画し、以下を順に確認する:
  //   1. 読み込みは scopedHandle.workspaceSettings を 1 回だけ使い、actions.loadSettingsStatus は使わない
  //   2. setValue('workspace', ...) は scopedHandle.setWorkspaceSetting に流れる
  //   3. setValue('user', ...) は actions.setWorkspaceSetting に流れる
  it('loads and writes workspace-scoped settings via workspaceByCwd while routing user scope to primary actions', async () => {
    scopedHandle.workspaceSettings.mockResolvedValue({
      v: 1,
      settings: [],
    });
    scopedHandle.setWorkspaceSetting.mockResolvedValue({
      ok: true,
      key: 'general.vimMode',
      scope: 'workspace',
      value: true,
      requiresRestart: false,
    });
    actions.setWorkspaceSetting.mockResolvedValue({
      ok: true,
      key: 'general.vimMode',
      scope: 'user',
      value: false,
      requiresRestart: false,
    });

    let hook: ReturnType<typeof useDaemonSettings> | undefined;
    function Probe() {
      hook = useDaemonSettings({ workspaceCwd: '/secondary', autoLoad: true });
      return null;
    }

    const root = createRoot(document.createElement('div'));
    await act(async () => {
      root.render(<Probe />);
    });

    expect(client.workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(scopedHandle.workspaceSettings).toHaveBeenCalledTimes(1);
    expect(actions.loadSettingsStatus).not.toHaveBeenCalled();

    await hook!.setValue('workspace', 'general.vimMode', true);
    expect(scopedHandle.setWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'general.vimMode',
      true,
    );
    expect(actions.setWorkspaceSetting).not.toHaveBeenCalled();

    await hook!.setValue('user', 'general.vimMode', false);
    expect(actions.setWorkspaceSetting).toHaveBeenCalledWith(
      'user',
      'general.vimMode',
      false,
    );

    await act(async () => {
      root.unmount();
    });
  });
});
