/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { renderHook, act } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import {
  IdeClient,
  IDEConnectionStatus,
  ideContextStore,
  type IDEConnectionState,
} from '@qwen-code/qwen-code-core';
import { useIdeTrustListener } from './useIdeTrustListener.js';
import * as trustedFolders from '../../config/trustedFolders.js';
import { useSettings } from '../contexts/SettingsContext.js';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: useIdeTrustListener.ts（VS Code 等の IDE コンパニオン拡張から届く
// 「ワークスペースが信頼されているか」の状態と接続状態を監視し、信頼状態が変わったら
// needsRestart=true と理由 restartReason を返すフック）のテスト。
// 呼び出し元は ui/AppContainer.tsx で、needsRestart が true になると再起動を促す表示が出る。
// テストの流れ: IdeClient のリスナー登録をモックで横取りし（statusChangeCallback / trustChangeCallback に保存）、
// テスト側からそのコールバックを直接呼んで「IDE から通知が来た」状況を再現する。

// Mock dependencies
// 依存モジュールをモックする。
// 【補足】IdeClient.getInstance() は常に同じ偽インスタンスを返す（シングルトンの再現）。
// ideContextStore は IDE から受け取ったワークスペース情報の保管場所で、get() の戻り値をテストごとに設定する。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  const ideClientInstance = {
    addTrustChangeListener: vi.fn(),
    removeTrustChangeListener: vi.fn(),
    addStatusChangeListener: vi.fn(),
    removeStatusChangeListener: vi.fn(),
    getConnectionStatus: vi.fn(() => ({
      status: IDEConnectionStatus.Disconnected,
    })),
  };
  return {
    ...original,
    IdeClient: {
      getInstance: vi.fn().mockResolvedValue(ideClientInstance),
    },
    ideContextStore: {
      get: vi.fn(),
      subscribe: vi.fn(),
    },
  };
});

// 【補足】引数なしの vi.mock() はモジュールの全 export を自動モック（中身のない vi.fn()）に置き換える。
vi.mock('../../config/trustedFolders.js');
vi.mock('../contexts/SettingsContext.js');

describe('useIdeTrustListener', () => {
  let mockSettings: LoadedSettings;
  let mockIdeClient: Awaited<ReturnType<typeof IdeClient.getInstance>>;
  let trustChangeCallback: (isTrusted: boolean) => void;
  let statusChangeCallback: (state: IDEConnectionState) => void;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockIdeClient = await IdeClient.getInstance();

    mockSettings = {
      merged: {
        security: {
          folderTrust: {
            enabled: true,
          },
        },
      },
    } as LoadedSettings;

    vi.mocked(useSettings).mockReturnValue(mockSettings);

    vi.mocked(mockIdeClient.addTrustChangeListener).mockImplementation((cb) => {
      trustChangeCallback = cb;
    });
    vi.mocked(mockIdeClient.addStatusChangeListener).mockImplementation(
      (cb) => {
        statusChangeCallback = cb;
      },
    );
  });

  // 【補足】enabled=false（AppContainer ではシェル実行サンドボックス時）なら IdeClient に一切触れないこと。
  it('does not initialize or disconnect an IDE client when disabled', () => {
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: undefined,
    });
    vi.mocked(IdeClient.getInstance).mockClear();
    const { unmount } = renderHook(() => useIdeTrustListener(false));
    unmount();
    expect(IdeClient.getInstance).not.toHaveBeenCalled();
    expect(mockIdeClient.addTrustChangeListener).not.toHaveBeenCalled();
    expect(mockIdeClient.addStatusChangeListener).not.toHaveBeenCalled();
  });

  it('should initialize correctly with no trust information', () => {
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: undefined,
      source: undefined,
    });

    const { result } = renderHook(() => useIdeTrustListener());

    expect(result.current.isIdeTrusted).toBe(undefined);
    expect(result.current.needsRestart).toBe(false);
    expect(result.current.restartReason).toBe('NONE');
  });

  // 【補足】初回接続で信頼状態が判明しても再起動は不要（直前の信頼状態が未知 undefined のため比較しない）。
  // ただし restartReason は接続変化 'CONNECTION_CHANGE' に更新される。
  it('should NOT set needsRestart when connecting for the first time', async () => {
    vi.mocked(mockIdeClient.getConnectionStatus).mockReturnValue({
      status: IDEConnectionStatus.Disconnected,
    });
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'ide',
    });
    const { result } = renderHook(() => useIdeTrustListener());

    // Manually trigger the initial connection state for the test setup
    // テストの準備として、初期の接続状態を手動で通知する。
    await act(async () => {
      statusChangeCallback({ status: IDEConnectionStatus.Disconnected });
    });

    expect(result.current.isIdeTrusted).toBe(undefined);
    expect(result.current.needsRestart).toBe(false);

    await act(async () => {
      vi.mocked(ideContextStore.get).mockReturnValue({
        workspaceState: { isTrusted: true },
      });
      statusChangeCallback({ status: IDEConnectionStatus.Connected });
    });

    expect(result.current.isIdeTrusted).toBe(true);
    expect(result.current.needsRestart).toBe(false);
    expect(result.current.restartReason).toBe('CONNECTION_CHANGE');
  });

  // 【補足】接続中に IDE 側で信頼が true → false に変わったら再起動が必要（理由 'TRUST_CHANGE'）。
  it('should set needsRestart when IDE trust changes', async () => {
    vi.mocked(mockIdeClient.getConnectionStatus).mockReturnValue({
      status: IDEConnectionStatus.Connected,
    });
    vi.mocked(ideContextStore.get).mockReturnValue({
      workspaceState: { isTrusted: true },
    });
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'ide',
    });

    const { result } = renderHook(() => useIdeTrustListener());

    // Manually trigger the initial connection state for the test setup
    // テストの準備として、初期の接続状態を手動で通知する。
    await act(async () => {
      statusChangeCallback({ status: IDEConnectionStatus.Connected });
    });

    expect(result.current.isIdeTrusted).toBe(true);
    expect(result.current.needsRestart).toBe(false);

    await act(async () => {
      vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
        isTrusted: false,
        source: 'ide',
      });
      vi.mocked(ideContextStore.get).mockReturnValue({
        workspaceState: { isTrusted: false },
      });
      trustChangeCallback(false);
    });

    expect(result.current.isIdeTrusted).toBe(false);
    expect(result.current.needsRestart).toBe(true);
    expect(result.current.restartReason).toBe('TRUST_CHANGE');
  });

  // 【補足】IDE が切断されて信頼状態が true → 不明になった場合も再起動が必要（理由 'CONNECTION_CHANGE'）。
  it('should set needsRestart when IDE disconnects', async () => {
    vi.mocked(mockIdeClient.getConnectionStatus).mockReturnValue({
      status: IDEConnectionStatus.Connected,
    });
    vi.mocked(ideContextStore.get).mockReturnValue({
      workspaceState: { isTrusted: true },
    });
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'ide',
    });

    const { result } = renderHook(() => useIdeTrustListener());

    // Manually trigger the initial connection state for the test setup
    // テストの準備として、初期の接続状態を手動で通知する。
    await act(async () => {
      statusChangeCallback({ status: IDEConnectionStatus.Connected });
    });

    expect(result.current.isIdeTrusted).toBe(true);
    expect(result.current.needsRestart).toBe(false);

    await act(async () => {
      vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
        isTrusted: undefined,
        source: undefined,
      });
      vi.mocked(ideContextStore.get).mockReturnValue(undefined);
      statusChangeCallback({ status: IDEConnectionStatus.Disconnected });
    });

    expect(result.current.isIdeTrusted).toBe(undefined);
    expect(result.current.needsRestart).toBe(true);
    expect(result.current.restartReason).toBe('CONNECTION_CHANGE');
  });

  // 【補足】再描画されても信頼状態が同じなら再起動フラグは立たないこと。
  it('should NOT set needsRestart if trust value does not change', async () => {
    vi.mocked(mockIdeClient.getConnectionStatus).mockReturnValue({
      status: IDEConnectionStatus.Connected,
    });
    vi.mocked(ideContextStore.get).mockReturnValue({
      workspaceState: { isTrusted: true },
    });
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'ide',
    });

    const { result, rerender } = renderHook(() => useIdeTrustListener());

    // Manually trigger the initial connection state for the test setup
    // テストの準備として、初期の接続状態を手動で通知する。
    await act(async () => {
      statusChangeCallback({ status: IDEConnectionStatus.Connected });
    });

    expect(result.current.isIdeTrusted).toBe(true);
    expect(result.current.needsRestart).toBe(false);

    rerender();

    expect(result.current.isIdeTrusted).toBe(true);
    expect(result.current.needsRestart).toBe(false);
  });
});
